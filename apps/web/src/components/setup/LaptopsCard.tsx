import { useEffect, useState, type ReactNode } from 'react';
import {
  isModelConnectionComplete,
  isModelSelectableForRouting,
  pickCheapestEconomyModel,
} from '@agy/shared';
import { BadgeCheck, Download, Fingerprint, KeyRound, Laptop, MonitorDown, Puzzle, SquareTerminal } from 'lucide-react';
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

/** What to paste on a laptop, for the way of connecting that was chosen. */
function setupText({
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
}): string {
  if (signIn === 'zero_exposure') {
    return app === 'ide_extension'
      ? `# 1. Users sign in at ${portal}\n# 2. Install the Antigravity Connect extension\n# 3. Click Connect IDE. No static key is stored on the device.`
      : `# 1. Users sign in at ${portal} and install agy-connect\n# 2. Link their device:\nagy-connect login --broker-url "${broker}" --gateway-url "${gateway}"`;
  }
  if (os === 'windows') {
    return signIn === 'mtls'
      ? `.\\client\\setup\\setup_laptop_windows.ps1 -Mode mtls -GatewayUrl "${gateway}" -ClientCertPath .\\client.pem -ClientKeyPath .\\client.key`
      : `.\\client\\setup\\setup_laptop_windows.ps1 -GatewayUrl "${gateway}" -ApiKey "<PASTE_PERSONAL_KEY>"`;
  }
  if (signIn === 'mtls') {
    return `sudo bash client/setup/setup_laptop_unix.sh --mode mtls --gateway-url "${gateway}" --cert ./client.pem --key ./client.key`;
  }
  return [
    `bash client/setup/setup_laptop_unix.sh --gateway-url "${gateway}" --api-key "<PASTE_PERSONAL_KEY>"`,
    '',
    `export AGY_LLM_GATEWAY_URL="${gateway}"`,
    'export AGY_LLM_GATEWAY_API_KEY="<PASTE_PERSONAL_KEY>"',
    'export AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai"',
    `agy models && agy --model ${sampleModelId || '<MODEL_ID>'} -p "Hello"`,
  ].join('\n');
}

export function LaptopsCard({
  people,
  citizen,
  gateway,
  broker,
  portal,
  shareLink,
}: {
  people: PeopleStep;
  /** A citizen program only allows sign-in tied to the device. */
  citizen: boolean;
  gateway: string;
  broker: string;
  portal: string;
  /** Where to send people first. */
  shareLink: string;
}) {
  const { pushToast } = useToast();
  const [os, setOs] = useState<Os>('macos');
  const [downloading, setDownloading] = useState(false);
  const [sampleModelId, setSampleModelId] = useState('');

  useEffect(() => {
    let active = true;
    getModels()
      .then((list) => {
        if (!active) return;
        const firstLive =
          pickCheapestEconomyModel(list) ??
          list.find((m) => isModelSelectableForRouting(m)) ??
          list.find((m) => isModelConnectionComplete(m));
        if (firstLive) setSampleModelId(firstLive.modelId);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const { laptopApp, laptopSignIn } = people;
  const byCertificate = laptopSignIn === 'mtls';
  const text = setupText({ app: laptopApp, signIn: laptopSignIn, os, gateway, broker, portal, sampleModelId });
  const notForCitizens = citizen ? 'Not available in a citizen program.' : null;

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

        <div className="overflow-hidden rounded-xl border border-line">
          <div className="flex flex-wrap items-center gap-2 border-b border-line bg-head/60 px-3.5 py-2">
            <SquareTerminal className="size-4 text-muted" strokeWidth={1.75} aria-hidden="true" />
            <span className="mr-auto text-small font-medium text-ink">Device setup</span>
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
            <CopyButton id="btn-copy-cli-setup" value={text} label="Copy" className="ledger-btn-secondary ledger-btn-sm" />
          </div>
          <pre
            data-testid="onboarding-cli-snippet"
            tabIndex={0}
            className="overflow-x-auto bg-paper px-3.5 py-3 text-caption leading-relaxed text-ink"
          >
            {text}
          </pre>
        </div>

        <CopyRow
          label="User portal URL"
          value={shareLink}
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
