import { useEffect, useState, type ReactNode } from 'react';
import {
  isModelConnectionComplete,
  isModelSelectableForRouting,
  pickCheapestEconomyModel,
  type ModelCatalogEntry,
} from '@agy/shared';
import {
  BadgeCheck,
  Download,
  Fingerprint,
  KeyRound,
  Laptop,
  MessageSquareText,
  MonitorDown,
  Puzzle,
  SquareTerminal,
} from 'lucide-react';
import { getMdmConfig, getModels } from '../../api/client';
import { useToast } from '../ToastProvider';
import { Card } from '../ui/Card';
import { Choices } from '../ui/Choices';
import { Segmented } from '../ui/KpiTabs';
import { CopyButton, CopyRow } from './parts';
import type { LaptopApp, LaptopSignIn } from './types';
import type { PeopleStep } from './usePeopleStep';

type Os = 'macos' | 'linux' | 'windows';

const OS: ReadonlyArray<{ id: Os; label: string }> = [
  { id: 'macos', label: 'macOS' },
  { id: 'linux', label: 'Linux' },
  { id: 'windows', label: 'Windows' },
];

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

function pickSampleModelId(models: readonly ModelCatalogEntry[]): string {
  const firstLive =
    pickCheapestEconomyModel(models) ??
    models.find((m) => isModelSelectableForRouting(m)) ??
    models.find((m) => isModelConnectionComplete(m));
  return firstLive?.modelId ?? '';
}

/** Builds the visual rollout steps and clean copyable message or commands for the selected setup. */
export function buildWorkstationRolloutPlan({
  app,
  signIn,
  os,
  gateway,
  broker,
  portal,
  sampleModelId,
}: {
  app: LaptopApp;
  signIn: LaptopSignIn;
  os: Os;
  gateway: string;
  broker: string;
  portal: string;
  sampleModelId: string;
}): WorkstationRolloutPlan {
  const modelArg = sampleModelId || '<MODEL_ID>';
  const osLabel = os === 'windows' ? 'Windows' : os === 'linux' ? 'Linux' : 'macOS';

  if (signIn === 'zero_exposure' && app === 'ide_extension') {
    return {
      heading: '3-step user rollout',
      steps: [
        {
          title: `Open ${portal}`,
          detail: 'Users sign in and download the pre-configured agy-connect.vsix extension.',
        },
        {
          title: 'Connect editor',
          detail:
            'Users click Sign In & Connect inside the VS Code or Antigravity sidebar (or Connect in VS Code / Antigravity IDE on the portal).',
        },
        {
          title: 'Start coding',
          detail:
            'Antigravity IDE chat, VS Code terminals, and agy CLI route through the gateway automatically (agy models / agy -p "Hello").',
        },
      ],
      snippetTitle: 'Team onboarding message',
      snippetKind: 'message',
      copyLabel: 'Copy onboarding message',
      snippet: [
        'You now have access to Antigravity through our enterprise gateway. Follow these 3 steps to get started:',
        '',
        `1. Open ${portal}, sign in, and download the pre-configured agy-connect.vsix extension.`,
        '2. Install agy-connect.vsix in VS Code or Antigravity IDE, then click "Sign In & Connect" in the sidebar (or "Connect in VS Code / Antigravity IDE" on the portal).',
        '3. Start coding — Antigravity IDE chat, VS Code terminals, and agy CLI route through the gateway automatically. Run `agy models` or `agy -p "Hello"` in a new terminal to verify.',
      ].join('\n'),
    };
  }

  if (signIn === 'zero_exposure') {
    return {
      heading: '3-step desktop rollout',
      steps: [
        {
          title: `Open ${portal}`,
          detail: 'Users sign in and download the desktop installer for macOS, Windows, or Linux.',
        },
        {
          title: 'Link device',
          detail: 'Users complete one-click pairing from the portal, or run the agy-connect login command below.',
        },
        {
          title: 'Verify and start coding',
          detail: 'Run agy-connect doctor to verify the local proxy is healthy, then start coding in any editor or agy CLI.',
        },
      ],
      snippetTitle: 'Link and verification commands',
      snippetKind: 'command',
      copyLabel: 'Copy commands',
      snippet: [
        `agy-connect login --broker-url "${broker}" --gateway-url "${gateway}"`,
        'agy-connect doctor',
      ].join('\n'),
    };
  }

  if (signIn === 'mtls') {
    return {
      heading: 'Managed certificate rollout',
      steps: [
        {
          title: `Download admin_settings.mtls.json (${osLabel})`,
          detail: `Click Device settings below to download the generated MDM configuration pointing to ${gateway}.`,
        },
        {
          title: `Deploy via MDM and share ${portal}`,
          detail:
            'Push admin_settings.mtls.json with your managed client certificate and key, and share the user portal for usage visibility.',
        },
        {
          title: 'Verify on a managed device',
          detail: 'Run the agy CLI check below to confirm certificate authentication and model routing.',
        },
      ],
      snippetTitle: 'Verification command',
      snippetKind: 'command',
      copyLabel: 'Copy command',
      snippet: `agy models && agy --model ${modelArg} -p "Hello"`,
    };
  }

  const envCommands =
    os === 'windows'
      ? [
          `$env:AGY_LLM_GATEWAY_URL="${gateway}"`,
          '$env:AGY_LLM_GATEWAY_API_KEY="<PASTE_PERSONAL_KEY>"',
          '$env:AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai"',
          `agy models && agy --model ${modelArg} -p "Hello"`,
        ]
      : [
          `export AGY_LLM_GATEWAY_URL="${gateway}"`,
          'export AGY_LLM_GATEWAY_API_KEY="<PASTE_PERSONAL_KEY>"',
          'export AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai"',
          `agy models && agy --model ${modelArg} -p "Hello"`,
        ];

  return {
    heading: 'Static API key rollout',
    steps: [
      {
        title: 'Download admin_settings.json (optional for MDM)',
        detail: `Click Device settings below to download pre-filled MDM settings pointing to ${gateway}.`,
      },
      {
        title: `Share ${portal} for key issuance`,
        detail: 'Users sign in to My usage to generate a personal API key and view setup instructions.',
      },
      {
        title: 'Verify in a terminal',
        detail: 'Set the gateway environment variables and run the agy CLI check below.',
      },
    ],
    snippetTitle: 'Verification commands',
    snippetKind: 'command',
    copyLabel: 'Copy commands',
    snippet: envCommands.join('\n'),
  };
}

export function LaptopsCard({
  people,
  citizen,
  gateway,
  broker,
  portal,
  shareLink,
  models: preloadedModels,
}: {
  people: PeopleStep;
  /** A citizen program only allows sign-in tied to the device. */
  citizen: boolean;
  gateway: string;
  broker: string;
  portal: string;
  /** Where to send people first. */
  shareLink: string;
  /** Optional preloaded model catalog to avoid duplicate fetches. */
  models?: readonly ModelCatalogEntry[] | null;
}) {
  const { pushToast } = useToast();
  const [os, setOs] = useState<Os>('macos');
  const [downloading, setDownloading] = useState(false);
  const [fetchedModelId, setFetchedModelId] = useState('');

  useEffect(() => {
    if (preloadedModels !== undefined) return;
    let active = true;
    getModels()
      .then((list) => {
        if (!active) return;
        const modelId = pickSampleModelId(list);
        if (modelId) setFetchedModelId(modelId);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [preloadedModels]);

  const sampleModelId = preloadedModels ? pickSampleModelId(preloadedModels) : fetchedModelId;
  const { laptopApp, laptopSignIn } = people;
  const byCertificate = laptopSignIn === 'mtls';
  const plan = buildWorkstationRolloutPlan({
    app: laptopApp,
    signIn: laptopSignIn,
    os,
    gateway,
    broker,
    portal,
    sampleModelId,
  });
  const notForCitizens = citizen ? 'Not available in a citizen program.' : null;
  const SnippetIcon = plan.snippetKind === 'message' ? MessageSquareText : SquareTerminal;

  async function downloadConfig() {
    setDownloading(true);
    try {
      const config = await getMdmConfig(byCertificate ? 'mtls' : 'phase1', byCertificate ? { os } : undefined);
      const url = URL.createObjectURL(new Blob([`${JSON.stringify(config, null, 2)}\n`], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = byCertificate ? 'admin_settings.mtls.json' : 'admin_settings.json';
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Download failed',
        description: err instanceof Error ? err.message : 'The device settings could not be downloaded.',
      });
    } finally {
      setDownloading(false);
    }
  }

  return (
    <Card
      testId="onboarding-workstation-kit"
      icon={Laptop}
      title="How devices connect"
      info="My usage shows users the connection method selected here. Device authentication is the safest option: tokens are short-lived and no static keys are stored on disk. Static API keys are for evaluation or legacy clients and can be disabled later in Settings."
    >
      <div className="space-y-5">
        <Group title="Distribution channel">
          <Choices
            label="Distribution channel"
            value={laptopApp}
            onChange={people.setLaptopApp}
            options={[
              {
                id: 'ide_extension',
                icon: Puzzle,
                label: 'IDE extension',
                badge: 'Recommended',
                detail: 'Inside Antigravity or VS Code',
                testId: 'onboarding-dist-ide-extension',
              },
              {
                id: 'desktop_installer',
                icon: MonitorDown,
                label: 'Desktop installer',
                detail: 'All editors and the command line',
                testId: 'onboarding-dist-desktop-installer',
              },
            ]}
          />
        </Group>
        <Group title="Authentication method">
          <Choices
            label="Authentication method"
            columns={3}
            value={laptopSignIn}
            onChange={people.setLaptopSignIn}
            options={[
              {
                id: 'zero_exposure',
                icon: Fingerprint,
                label: 'Device authentication',
                detail: 'Short-lived tokens, no static keys on disk',
                testId: 'onboarding-auth-zero-exposure',
              },
              {
                id: 'mtls',
                icon: BadgeCheck,
                label: 'Certificates',
                detail: 'Provisioned via device management (MDM)',
                unavailable: notForCitizens,
                testId: 'onboarding-auth-mtls',
              },
              {
                id: 'phase1',
                icon: KeyRound,
                label: 'Static API keys',
                detail: 'For evaluation or legacy clients',
                unavailable: notForCitizens,
                testId: 'onboarding-auth-phase1',
              },
            ]}
          />
        </Group>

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
            <SnippetIcon className="size-4 text-muted" strokeWidth={1.75} aria-hidden="true" />
            <span className="mr-auto text-small font-medium text-ink">{plan.snippetTitle}</span>
            {laptopSignIn !== 'zero_exposure' ? (
              <>
                <Segmented label="Operating system" options={OS} value={os} onChange={setOs} />
                <button
                  type="button"
                  id="btn-onboarding-download-mdm"
                  disabled={downloading}
                  onClick={() => void downloadConfig()}
                  className="ledger-btn-secondary ledger-btn-sm"
                >
                  <Download className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                  {downloading ? 'Preparing…' : 'Device settings'}
                </button>
              </>
            ) : null}
            <CopyButton
              id="btn-copy-cli-setup"
              value={plan.snippet}
              label={plan.copyLabel}
              className="ledger-btn-secondary ledger-btn-sm"
            />
          </div>
          {plan.snippetKind === 'message' ? (
            <div
              data-testid="onboarding-cli-snippet"
              tabIndex={0}
              className="whitespace-pre-wrap break-words bg-paper px-3.5 py-3 text-small leading-relaxed text-ink"
            >
              {plan.snippet}
            </div>
          ) : (
            <pre
              data-testid="onboarding-cli-snippet"
              tabIndex={0}
              className="overflow-x-auto bg-paper px-3.5 py-3 text-caption leading-relaxed text-ink"
            >
              {plan.snippet}
            </pre>
          )}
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

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <p aria-hidden="true" className="mb-2 text-small font-medium text-mid">
        {title}
      </p>
      {children}
    </div>
  );
}
