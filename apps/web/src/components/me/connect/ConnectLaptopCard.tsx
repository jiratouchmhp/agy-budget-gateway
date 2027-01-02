import { useEffect, useState } from 'react';
import {
  AppWindow,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  LaptopMinimal,
  Puzzle,
  Terminal,
  Undo2,
} from 'lucide-react';
import type {
  EnrolledDevice,
  PrimaryDistributionChannel,
  SetupManifestArtifact,
  SetupManifestArtifactArch,
  SetupManifestArtifactOs,
} from '@agy/shared';
import { fill, type PortalCopy } from '../../../i18n/portalCopy';
import { cn } from '../../../utils/cn';
import { EXTERNAL_LINK_REL, isSafeRelativePath, safeHttpUrl } from '../../../utils/url';
import { Card } from '../../ui/Card';
import { Chip, IconTile } from '../../ui/Chip';
import { Segmented } from '../../ui/KpiTabs';
import { linkClass } from '../../ui/Page';
import type { MyFormat } from '../format';
import {
  artifactName,
  detectOs,
  fileSize,
  type IdeEditorChoice,
  type LaptopConnection,
} from './connection';
import { IdePanel } from './IdePanel';
import { Command, CopyButton, Disclosure, Step } from './parts';
import { useLaptopLink } from './useLaptopLink';

type ConnectMode = 'ide' | 'terminal';
type TerminalTarget = 'macos-arm64' | 'macos-amd64' | 'windows-amd64' | 'linux-amd64';

const TARGET_META: Record<
  TerminalTarget,
  { os: SetupManifestArtifactOs; arch: SetupManifestArtifactArch; defaultFilename: string }
> = {
  'macos-arm64': { os: 'macos', arch: 'arm64', defaultFilename: 'agy-connect' },
  'macos-amd64': { os: 'macos', arch: 'amd64', defaultFilename: 'agy-connect' },
  'windows-amd64': { os: 'windows', arch: 'amd64', defaultFilename: 'agy-connect.exe' },
  'linux-amd64': { os: 'linux', arch: 'amd64', defaultFilename: 'agy-connect' },
};

function detectTerminalTarget(): TerminalTarget {
  if (typeof navigator === 'undefined') return 'macos-arm64';
  const os = detectOs();
  if (os === 'windows') return 'windows-amd64';
  if (os === 'linux') return 'linux-amd64';
  const ua = (navigator.userAgent || '').toLowerCase();
  if (ua.includes('x86_64') || ua.includes('x64')) return 'macos-amd64';
  return 'macos-arm64';
}

function isLoopbackHttp(url: string): boolean {
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(url.trim());
}

function safeDownloadHref(url: string | null | undefined): string | null {
  if (isSafeRelativePath(url)) return url.trim();
  return safeHttpUrl(url, { allowHttp: typeof url === 'string' && isLoopbackHttp(url) });
}

function isExternalDownloadUrl(url: string): boolean {
  if (!url.startsWith('https://')) return false;
  try {
    return typeof window !== 'undefined' && new URL(url).origin !== window.location.origin;
  } catch {
    return false;
  }
}

function checksumVerifyCommand(os: SetupManifestArtifactOs, filename: string): string {
  if (os === 'windows') {
    return `Get-FileHash "$env:USERPROFILE\\Downloads\\${filename}" -Algorithm SHA256`;
  }
  if (os === 'linux') {
    return `sha256sum ~/Downloads/${filename}`;
  }
  return `shasum -a 256 ~/Downloads/${filename}`;
}

function pickBinaryArtifact(
  binaries: readonly SetupManifestArtifact[],
  target: TerminalTarget,
): { primary: SetupManifestArtifact | null; alternates: SetupManifestArtifact[] } {
  const { os, arch } = TARGET_META[target];
  const forOs = binaries.filter((a) => a.os === os);
  const exact = forOs.find((a) => a.arch === arch) ?? null;
  if (os === 'macos') {
    return {
      primary: exact ?? forOs.find((a) => a.arch === 'universal') ?? null,
      alternates: [],
    };
  }
  const primary = exact ?? forOs[0] ?? null;
  return {
    primary,
    alternates: forOs.filter((a) => a !== primary),
  };
}

function TerminalAgentPanel({
  connection,
  copy,
}: {
  connection: LaptopConnection;
  copy: PortalCopy;
}) {
  const tp = copy.portal;
  const [target, setTarget] = useState<TerminalTarget>(detectTerminalTarget);
  const [verifyOpen, setVerifyOpen] = useState(false);

  const binaries = connection.artifacts.filter((a) => a.kind === 'binary' && a.available);
  const meta = TARGET_META[target];
  const { primary, alternates } = pickBinaryArtifact(binaries, target);
  const filename = primary?.filename ?? meta.defaultFilename;
  const sha256 = primary?.sha256?.trim() || null;
  const verifyCmd = checksumVerifyCommand(meta.os, filename);
  const safePrimaryUrl = primary ? safeDownloadHref(primary.downloadUrl) : null;
  const safeChecksumsUrl = safeDownloadHref(connection.checksumsUrl);
  const external = safePrimaryUrl ? isExternalDownloadUrl(safePrimaryUrl) : false;

  return (
    <div data-testid="connect-terminal-agent-panel" className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented
          label={tp.terminalAgentOsAria}
          testId="terminal-agent-os-selector"
          value={target}
          onChange={setTarget}
          options={[
            {
              id: 'macos-arm64',
              label: tp.terminalAgentOsMacArm,
              testId: 'terminal-agent-os-macos-arm64',
            },
            {
              id: 'macos-amd64',
              label: tp.terminalAgentOsMacIntel,
              testId: 'terminal-agent-os-macos-amd64',
            },
            {
              id: 'windows-amd64',
              label: tp.terminalAgentOsWindows,
              testId: 'terminal-agent-os-windows-amd64',
            },
            {
              id: 'linux-amd64',
              label: tp.terminalAgentOsLinux,
              testId: 'terminal-agent-os-linux-amd64',
            },
          ]}
        />
        {safeChecksumsUrl ? (
          <a
            href={safeChecksumsUrl}
            target="_blank"
            rel={EXTERNAL_LINK_REL}
            className={`${linkClass} text-small`}
          >
            checksums.txt
          </a>
        ) : null}
      </div>

      <div className="grid grid-cols-1 gap-x-8 gap-y-6 lg:grid-cols-2">
        <Step number={1} title={tp.terminalAgentStep1Title}>
          <p className="text-small text-mid">{tp.terminalAgentStep1Desc}</p>
          <div className="flex flex-wrap items-center gap-2">
            {primary && safePrimaryUrl ? (
              <a
                href={safePrimaryUrl}
                {...(external ? { target: '_blank', rel: EXTERNAL_LINK_REL } : { download: primary.filename })}
                data-testid="btn-download-terminal-agent"
                className="ledger-btn-primary"
              >
                <Download className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                {fill(tp.terminalAgentDownloadBtn, { filename: primary.filename })}
                {primary.sizeBytes ? ` (${fileSize(primary.sizeBytes)})` : ''}
              </a>
            ) : (
              <button
                type="button"
                disabled
                data-testid="btn-download-terminal-agent"
                className="ledger-btn-secondary"
              >
                <Download className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                {tp.terminalAgentDownloadUnavailable}
              </button>
            )}
          </div>

          {!primary ? (
            <p data-testid="terminal-agent-no-artifact" className="text-small text-warn">
              {tp.terminalAgentNoArtifact}
            </p>
          ) : null}

          {alternates.length > 0 ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted">
              <span>{tp.terminalAgentOtherArchLabel}</span>
              {alternates.map((alt) => {
                const safeAltUrl = safeDownloadHref(alt.downloadUrl);
                if (!safeAltUrl) return null;
                const altExternal = isExternalDownloadUrl(safeAltUrl);
                return (
                  <a
                    key={alt.id}
                    href={safeAltUrl}
                    {...(altExternal ? { target: '_blank', rel: EXTERNAL_LINK_REL } : { download: alt.filename })}
                    className={linkClass}
                  >
                    {artifactName(alt)}
                  </a>
                );
              })}
            </div>
          ) : null}

          {sha256 ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted">
                <span
                  data-testid="terminal-agent-sha256"
                  title={sha256}
                  className="font-mono-tabular break-all"
                >
                  SHA-256: {sha256}
                </span>
                <CopyButton
                  quiet
                  value={sha256}
                  copy={copy}
                  label={tp.copySha256}
                  testId="btn-copy-terminal-agent-sha256"
                />
              </div>
              <div className="overflow-hidden rounded-xl border border-line bg-paper">
                <button
                  type="button"
                  data-testid="terminal-agent-verify-toggle"
                  aria-expanded={verifyOpen}
                  onClick={() => setVerifyOpen((prev) => !prev)}
                  className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-caption font-medium text-ink transition-colors hover:bg-well/70"
                >
                  <span>{tp.terminalAgentVerifyToggle}</span>
                  <ChevronDown
                    aria-hidden="true"
                    strokeWidth={1.75}
                    className={cn(
                      'size-3.5 shrink-0 text-muted transition-transform duration-200',
                      verifyOpen && 'rotate-180',
                    )}
                  />
                </button>
                {verifyOpen ? (
                  <div
                    data-testid="terminal-agent-verify-panel"
                    className="anim-fade border-t border-line p-2.5 [--d:0ms]"
                  >
                    <Command
                      title={tp.terminalAgentVerifyTitle}
                      value={verifyCmd}
                      copy={copy}
                      testId="terminal-agent-verify-cmd"
                      copyTestId="btn-copy-terminal-agent-verify"
                    />
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
        </Step>

        <Step number={2} title={tp.terminalAgentStep2Title}>
          <p className="text-small text-mid">{tp.terminalAgentStep2Desc}</p>
          <Command
            title={tp.terminalAgentLoginTitle}
            value="agy-connect login"
            copy={copy}
            copyLabel={tp.btnCopyCliCommand}
            testId="terminal-agent-login-cmd"
            copyTestId="btn-copy-terminal-agent-login"
          />
          <p className="text-caption text-muted">{tp.terminalAgentPathHint}</p>
        </Step>

        <div className="border-t border-line pt-5 lg:col-span-2">
          <Step number={3} title={tp.terminalAgentStep3Title}>
            <div className="flex items-start gap-2.5 rounded-xl border border-line bg-paper px-3.5 py-3 text-small text-mid">
              <CheckCircle2
                className="mt-0.5 size-4 shrink-0 text-good"
                strokeWidth={1.75}
                aria-hidden="true"
              />
              <p>{tp.terminalAgentStep3Desc}</p>
            </div>
          </Step>
        </div>
      </div>
    </div>
  );
}

/** AI Enterprise Gateway IDE extension and optional always-on terminal agent onboarding. */
export function ConnectLaptopCard({
  connection,
  activeDevices,
  devices = [],
  allowed,
  onRefreshDevices,
  requestedChannel: _requestedChannel = null,
  requestedEditor = null,
  expandNonce = 0,
  fromExtension = false,
  copy,
  format,
}: {
  connection: LaptopConnection;
  activeDevices: number;
  devices?: readonly EnrolledDevice[];
  allowed: boolean;
  onRefreshDevices?: () => Promise<void> | void;
  requestedChannel?: PrimaryDistributionChannel | null;
  requestedEditor?: IdeEditorChoice | null;
  expandNonce?: number;
  fromExtension?: boolean;
  copy: PortalCopy;
  format: MyFormat;
}) {
  const tp = copy.portal;
  const extensionEnabled = connection.channels.includes('ide_extension');
  const terminalAgentEnabled = connection.terminalAgentEnabled === true;
  const bothEnabled = extensionEnabled && terminalAgentEnabled;
  const anyEnabled = extensionEnabled || terminalAgentEnabled;

  const [mode, setMode] = useState<ConnectMode>(() => (extensionEnabled ? 'ide' : 'terminal'));
  const activeMode: ConnectMode =
    !extensionEnabled && terminalAgentEnabled
      ? 'terminal'
      : !terminalAgentEnabled
        ? 'ide'
        : mode;

  const link = useLaptopLink(copy);
  const connected = activeDevices > 0;
  const [open, setOpen] = useState<boolean | null>(() => (expandNonce > 0 ? true : null));
  const expanded = open ?? !connected;

  useEffect(() => {
    if (expandNonce <= 0) return;
    setOpen(true);
  }, [expandNonce]);

  if (!expanded) {
    return (
      <Card
        span={12}
        flush
        id="portal-zero-exposure-connect"
        label={tp.connectCardTitle}
        testId="portal-zero-exposure-connect"
      >
        <button
          type="button"
          id="portal-connect-summary-toggle"
          data-testid="portal-connect-summary-bar"
          aria-expanded={false}
          onClick={() => setOpen(true)}
          className="flex w-full items-center gap-3 rounded-2xl px-[18px] py-3.5 text-left transition-colors hover:bg-row-hover focus-visible:-outline-offset-2"
        >
          <IconTile icon={LaptopMinimal} />
          <span className="min-w-0 flex-1">
            <span className="block text-body font-semibold text-secondary-ink">{tp.addAnotherDevice}</span>
            <span className="block text-small text-mid">
              {tp.connectedSummaryPrefix} {activeDevices} {activeDevices === 1 ? tp.connectedDeviceSingular : tp.connectedDevicePlural}
            </span>
          </span>
          <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden="true" />
        </button>
      </Card>
    );
  }

  const panel = { connection, copy, format, link, allowed, activeDevices, devices, onRefreshDevices };
  return (
    <Card
      span={12}
      flush
      id="portal-zero-exposure-connect"
      icon={LaptopMinimal}
      title={tp.connectCardTitle}
      info={tp.connectCardSubtitle}
      testId="portal-zero-exposure-connect"
      action={
        connected ? (
          <button type="button" data-testid="portal-connect-collapse-btn" onClick={() => setOpen(false)} className="ledger-btn-secondary ledger-btn-sm">
            {tp.hideSetup}
          </button>
        ) : null
      }
    >
      {!anyEnabled ? (
        <p data-testid="portal-no-distribution-channels" className="px-[18px] pb-5 text-body text-mid">
          {tp.noChannelsEnabled}
        </p>
      ) : (
        <div className="space-y-4 px-[18px] pb-5">
          {bothEnabled ? (
            <div
              role="group"
              aria-label={tp.connectModeAria}
              data-testid="connect-mode-toggle"
              className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-xl border border-line bg-well p-1"
            >
              <button
                type="button"
                data-testid="connect-mode-ide"
                aria-pressed={activeMode === 'ide'}
                onClick={() => setMode('ide')}
                className={cn(
                  'inline-flex min-h-10 items-center gap-2 rounded-lg px-3 py-1.5 text-small font-medium transition-colors sm:min-h-8',
                  activeMode === 'ide'
                    ? 'bg-card text-ink shadow-[var(--elevation-ledger)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                <Puzzle className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                <span>{tp.channelIdeExtension}</span>
                <Chip tone="blue">{tp.badgeRecommended}</Chip>
              </button>
              <button
                type="button"
                data-testid="connect-mode-terminal"
                aria-pressed={activeMode === 'terminal'}
                onClick={() => setMode('terminal')}
                className={cn(
                  'inline-flex min-h-10 items-center gap-2 rounded-lg px-3 py-1.5 text-small font-medium transition-colors sm:min-h-8',
                  activeMode === 'terminal'
                    ? 'bg-card text-ink shadow-[var(--elevation-ledger)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                <Terminal className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                <span>{tp.channelTerminalAgent}</span>
                <Chip tone={activeMode === 'terminal' ? 'good' : 'plain'}>{tp.badgeAlwaysOn}</Chip>
              </button>
            </div>
          ) : null}

          {link.error ? (
            <p role="alert" className="rounded-xl border border-status-blocked-border bg-bad-soft/40 px-3.5 py-2.5 text-small text-bad">
              {link.error}
            </p>
          ) : null}

          <div className="anim-fade [--d:0ms]" key={activeMode}>
            {activeMode === 'terminal' ? (
              <TerminalAgentPanel connection={connection} copy={copy} />
            ) : (
              <IdePanel {...panel} requestedEditor={requestedEditor} fromExtension={fromExtension} />
            )}
          </div>
        </div>
      )}

      <div className="divide-y divide-line overflow-hidden rounded-b-[15px] border-t border-line">
        <Disclosure
          icon={AppWindow}
          title={tp.monitorUsageTitle}
          hint={tp.monitorUsageHint}
          boxTestId="portal-usage-monitor-discovery"
          testId="portal-usage-monitor-toggle"
        >
          <div className="max-w-[72ch] space-y-2 rounded-xl border border-line bg-paper px-3.5 py-3 text-small text-mid">
            <p className="font-semibold text-ink">{tp.monitorIdeTitle}</p>
            <p>{tp.monitorIdeBody}</p>
            <p className="text-caption text-muted">{tp.monitorTerminalNote}</p>
          </div>
        </Disclosure>
        <Disclosure
          icon={Undo2}
          title={tp.revertToggleTitle}
          hint={tp.revertToggleHint}
          id="portal-revert-toggle"
          testId="portal-revert-toggle"
          panelTestId="portal-revert-panel"
        >
          <p className="max-w-[72ch] text-small text-mid">{tp.revertBody}</p>
          <div className="mt-3 max-w-[72ch] rounded-xl border border-line bg-paper px-3.5 py-3 text-small text-mid">
            <p className="font-semibold text-ink">{tp.revertIdeTitle}</p>
            <p className="mt-1">{tp.revertIdeDesc}</p>
          </div>
        </Disclosure>
      </div>
    </Card>
  );
}
