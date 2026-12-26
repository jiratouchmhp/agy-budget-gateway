import { useState } from 'react';
import { CheckCircle2, Clock3, Download, Link2, RefreshCw } from 'lucide-react';
import type { EnrolledDevice } from '@agy/shared';
import { fill, type PortalCopy } from '../../../i18n/portalCopy';
import { cn } from '../../../utils/cn';
import { Chip } from '../../ui/Chip';
import { Segmented } from '../../ui/KpiTabs';
import { linkClass } from '../../ui/Page';
import type { MyFormat } from '../format';
import {
  artifactName,
  detectOs,
  fileSize,
  latestActiveDevice,
  type ComputerOs,
  type LaptopConnection,
} from './connection';
import { Command, Step } from './parts';
import type { LaptopLink } from './useLaptopLink';

type Choice = ComputerOs | 'jetbrains';
const JETBRAINS_COMMAND = 'agy-connect env --format jetbrains';
const DOCTOR_COMMAND = 'agy-connect doctor';
const TEST_PROMPT_COMMAND = 'agy -p "Hello"';

function isExternalDownloadUrl(url: string): boolean {
  if (!url.startsWith('https://')) return false;
  try {
    return typeof window !== 'undefined' && new URL(url).origin !== window.location.origin;
  } catch {
    return false;
  }
}

/** Connect with an installer or a single program file, or print the settings for JetBrains and Zed. */
export function DesktopPanel({
  connection,
  link,
  allowed,
  activeDevices = 0,
  devices = [],
  onRefreshDevices,
  copy,
  format,
}: {
  connection: LaptopConnection;
  link: LaptopLink;
  allowed: boolean;
  activeDevices?: number;
  devices?: readonly EnrolledDevice[];
  onRefreshDevices?: () => Promise<void> | void;
  copy: PortalCopy;
  format: MyFormat;
}) {
  const tp = copy.portal;
  const { artifacts, brokerUrl, gatewayUrl, checksumsUrl } = connection;
  const [os, setOs] = useState<Choice>(detectOs);
  const [checking, setChecking] = useState(false);
  const installers = artifacts.filter((a) => a.kind === 'installer' && a.os === os && a.available);
  const binaries = artifacts.filter((a) => a.kind === 'binary' && a.os === os && a.available);
  const hasInstaller = installers.length > 0;
  const made = link.made?.target === 'desktop' ? link.made.data : null;
  const file = binaries[0]?.filename ?? (os === 'windows' ? 'agy-connect.exe' : 'agy-connect');
  const login = `login --broker-url "${brokerUrl}" --gateway-url "${gatewayUrl}"`;
  const steps = os === 'windows' ? `.\\${file} ${login}` : `chmod +x ./${file}\n./${file} ${login}`;

  const latestDevice = latestActiveDevice(devices);
  const deviceCountText =
    activeDevices === 1
      ? tp.step3StatusDeviceCountOne
      : fill(tp.step3StatusDeviceCountMany, { n: activeDevices });

  async function handleCheckConnection() {
    if (!onRefreshDevices || checking) return;
    setChecking(true);
    try {
      await onRefreshDevices();
    } finally {
      setChecking(false);
    }
  }

  const connectionStatusStrip = (
    <div
      data-testid="portal-desktop-step3-connection-status"
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-paper px-3.5 py-2.5"
    >
      {activeDevices > 0 ? (
        <>
          <div className="flex flex-wrap items-center gap-2.5">
            <Chip tone="good" icon={CheckCircle2}>
              <span data-testid="portal-desktop-step3-status-pill">
                {latestDevice
                  ? fill(tp.step3StatusConnected, { device: latestDevice.deviceName })
                  : tp.step3StatusConnectedFallback}
              </span>
            </Chip>
            <span className="text-small text-mid">{deviceCountText}</span>
          </div>
          {onRefreshDevices ? (
            <button
              type="button"
              data-testid="btn-desktop-check-connection"
              disabled={checking}
              onClick={() => void handleCheckConnection()}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <RefreshCw
                className={cn('size-3.5', checking && 'animate-spin')}
                strokeWidth={1.75}
                aria-hidden="true"
              />
              {checking ? tp.step3CheckingConnectionBtn : copy.common.refresh}
            </button>
          ) : null}
        </>
      ) : (
        <>
          <Chip tone="plain" icon={Clock3}>
            <span data-testid="portal-desktop-step3-status-pill">{tp.step3StatusWaitingDevice}</span>
          </Chip>
          {onRefreshDevices ? (
            <button
              type="button"
              data-testid="btn-desktop-check-connection"
              disabled={checking}
              onClick={() => void handleCheckConnection()}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <RefreshCw
                className={cn('size-3.5', checking && 'animate-spin')}
                strokeWidth={1.75}
                aria-hidden="true"
              />
              {checking ? tp.step3CheckingConnectionBtn : tp.step3CheckConnectionBtn}
            </button>
          ) : null}
        </>
      )}
    </div>
  );

  return (
    <div data-testid="portal-channel-panel-desktop_installer" className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented
          label={tp.connectOsAria}
          value={os}
          onChange={setOs}
          options={(
            [
              ['macos', 'macOS'],
              ['windows', 'Windows'],
              ['linux', 'Linux'],
              ['jetbrains', 'JetBrains / Zed'],
            ] as const
          ).map(([id, label]) => ({ id, label, testId: `portal-desktop-os-${id}` }))}
        />
        <a href={checksumsUrl} target="_blank" rel="noopener noreferrer" className={`${linkClass} text-small`}>
          checksums.txt
        </a>
      </div>

      {os === 'jetbrains' ? (
        <div className="max-w-2xl space-y-3">
          <h3 className="text-body font-semibold text-ink">{tp.jetbrainsTitle}</h3>
          <p className="text-small text-mid">{tp.jetbrainsDesc}</p>
          <Command
            title={tp.desktopQuickStepsTitle}
            value={JETBRAINS_COMMAND}
            copy={copy}
            copyLabel={tp.btnCopyEnvCmd}
            copyId="btn-copy-jetbrains-env"
            copyTestId="btn-copy-jetbrains-env"
            testId="portal-jetbrains-snippet"
          />
          <p className="text-small text-muted">{tp.jetbrainsHint}</p>
          {connectionStatusStrip}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-x-8 gap-y-6 lg:grid-cols-2">
          <Step number={1} title={tp.step1InstallHelper}>
            {hasInstaller || binaries.length > 0 ? (
              <>
                <p className="text-small text-mid">{hasInstaller ? tp.desktopInstallerDesc : tp.desktopBinaryOnlyDesc}</p>
                <div className="flex flex-wrap gap-2">
                  {(hasInstaller ? installers : binaries).map((a) => {
                    const external = isExternalDownloadUrl(a.downloadUrl);
                    return (
                      <a
                        key={a.id}
                        href={a.downloadUrl}
                        {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : { download: a.filename })}
                        data-testid={`btn-download-${hasInstaller ? 'pkg' : 'bin'}-${a.id}`}
                        className="ledger-btn-secondary"
                      >
                        <Download className="size-3.5" aria-hidden="true" />
                        {artifactName(a)}
                        {hasInstaller && a.sizeBytes ? ` (${fileSize(a.sizeBytes)})` : ''}
                      </a>
                    );
                  })}
                </div>
                {hasInstaller ? null : <Command title={tp.desktopQuickStepsTitle} value={steps} copy={copy} boxTestId="portal-binary-2line-instructions" />}
              </>
            ) : (
              <p className="text-small text-mid">{tp.desktopNoArtifacts}</p>
            )}
          </Step>

          <Step number={2} title={tp.desktopConnectStep2Title} note={tp.singleUseCodeTag}>
            <p className="text-small text-mid">{hasInstaller ? tp.desktopOneClickDesc : tp.desktopBinaryConnectDesc}</p>
            <button
              type="button"
              id="btn-connect-desktop-1click"
              data-testid="btn-connect-desktop-1click"
              aria-busy={link.busy === 'desktop' || undefined}
              disabled={link.busy !== null || !allowed}
              onClick={() => void link.connect('desktop', hasInstaller)}
              className={activeDevices === 0 ? 'ledger-btn-primary' : 'ledger-btn-secondary'}
            >
              {link.busy === 'desktop' ? null : <Link2 className="size-3.5" aria-hidden="true" />}
              {link.busy === 'desktop' ? tp.btnMintingLink : hasInstaller ? tp.btnConnectDesktop : tp.btnGenerateCliLogin}
            </button>
            {made ? (
              <div data-testid="portal-bootstrap-fallback-desktop" className="anim-fade space-y-2.5 [--d:0ms]">
                <div className="flex flex-wrap items-center justify-between gap-2 text-small">
                  <span className="font-semibold text-ink">{hasInstaller ? tp.desktopFallbackHeading : tp.desktopQuickStepsTitle}</span>
                  <span className="font-mono-tabular text-caption text-muted">
                    {copy.common.expires} {format.time(made.expiresAt)}
                  </span>
                </div>
                <Command
                  title={tp.desktopFallbackDesc}
                  value={`agy-connect login --broker-url "${made.brokerUrl}" --gateway-url "${made.gatewayUrl}" --code "${made.bootstrapCode}"`}
                  copy={copy}
                  copyLabel={tp.btnCopyCliCommand}
                  copyTestId="btn-copy-desktop-cli"
                  testId="portal-desktop-fallback-cli"
                />
                {hasInstaller ? (
                  <a href={made.deepLinks.desktopApp} className={`${linkClass} text-small`}>
                    {tp.btnLaunchDesktopAgain}
                  </a>
                ) : null}
              </div>
            ) : null}
          </Step>

          <div data-testid="portal-desktop-step3" className="border-t border-line pt-5 lg:col-span-2">
            <Step number={3} title={tp.step3StartUsingTools} note={tp.step3LocalProxyTag}>
              <p className="text-small text-mid">{tp.desktopStep3Desc}</p>
              <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
                <Command
                  title={tp.desktopStep3DoctorTitle}
                  value={DOCTOR_COMMAND}
                  copy={copy}
                  testId="portal-desktop-step3-doctor"
                  copyTestId="btn-copy-desktop-step3-doctor"
                />
                <Command
                  title={tp.desktopStep3PromptTitle}
                  value={TEST_PROMPT_COMMAND}
                  copy={copy}
                  testId="portal-desktop-step3-prompt"
                  copyTestId="btn-copy-desktop-step3-prompt"
                />
              </div>
              {connectionStatusStrip}
            </Step>
          </div>
        </div>
      )}
    </div>
  );
}
