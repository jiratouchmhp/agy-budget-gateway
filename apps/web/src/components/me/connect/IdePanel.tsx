import { useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Clock3,
  CodeXml,
  Copy,
  Download,
  ExternalLink,
  Link2,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Undo2,
} from 'lucide-react';
import type { EnrolledDevice } from '@agy/shared';
import { fill, type PortalCopy } from '../../../i18n/portalCopy';
import { cn } from '../../../utils/cn';
import { EXTERNAL_LINK_REL, isSafeRelativePath, safeHttpUrl } from '../../../utils/url';
import { Marked } from '../../ui/Card';
import { Chip } from '../../ui/Chip';
import { Segmented } from '../../ui/KpiTabs';
import { linkClass } from '../../ui/Page';
import type { MyFormat } from '../format';
import {
  deepLinkForEditor,
  fileSize,
  latestActiveDevice,
  readStoredEditorChoice,
  resolveVsixPreconfiguredHost,
  vsixCliCommand,
  writeStoredEditorChoice,
  type IdeEditorChoice,
  type LaptopConnection,
} from './connection';
import { Command, CopyButton, Step } from './parts';
import type { LaptopLink } from './useLaptopLink';

const IDE_CLI_QUICKSTART = 'source ~/.config/antigravity/gateway.env && agy models\nagy -p "Hello"';

function PrimaryCopyButton({
  value,
  label,
  copiedLabel,
  testId,
}: {
  value: string;
  label: string;
  copiedLabel: string;
  testId?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const Icon = copied ? Check : Copy;
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={() => {
        void navigator.clipboard?.writeText(value);
        setCopied(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 1800);
      }}
      className="ledger-btn-primary ledger-btn-sm shrink-0"
    >
      <Icon className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
      <span aria-live="polite">{copied ? copiedLabel : label}</span>
    </button>
  );
}

/** Connect through the extension for Antigravity IDE, VS Code, or VS Code Insiders. */
export function IdePanel({
  connection,
  link,
  allowed,
  activeDevices = 0,
  devices = [],
  onRefreshDevices,
  requestedEditor,
  fromExtension = false,
  copy,
  format,
}: {
  connection: LaptopConnection;
  link: LaptopLink;
  /** False for a paused account. */
  allowed: boolean;
  activeDevices?: number;
  devices?: readonly EnrolledDevice[];
  onRefreshDevices?: () => Promise<void> | void;
  requestedEditor?: IdeEditorChoice | null;
  fromExtension?: boolean;
  copy: PortalCopy;
  format: MyFormat;
}) {
  const tp = copy.portal;
  const { marketplaceUrl, artifacts, setupUrl, checksumsUrl } = connection;
  const vsix = artifacts.find((a) => a.kind === 'vsix' || a.id === 'extension-vsix') ?? null;
  const preconfiguredHost = resolveVsixPreconfiguredHost(vsix, connection);
  const rawVersion = connection.extensionVersion?.trim() || null;
  const formattedVersion = rawVersion ? (rawVersion.startsWith('v') ? rawVersion : `v${rawVersion}`) : null;
  const autoUpdatesOn = connection.autoUpdateSupported !== false && Boolean(connection.autoUpdateSupported || vsix?.available);
  const checksumSha256 = connection.vsixSha256 || vsix?.sha256 || null;
  const made = link.made?.target === 'ide' ? link.made.data : null;

  const [editor, setEditor] = useState<IdeEditorChoice>(() => requestedEditor ?? readStoredEditorChoice());
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    if (!requestedEditor) return;
    setEditor(requestedEditor);
    writeStoredEditorChoice(requestedEditor);
  }, [requestedEditor]);

  function handleSelectEditor(next: IdeEditorChoice) {
    setEditor(next);
    writeStoredEditorChoice(next);
  }

  async function handleCheckConnection() {
    if (!onRefreshDevices || checking) return;
    setChecking(true);
    try {
      await onRefreshDevices();
    } finally {
      setChecking(false);
    }
  }

  const editorLabel =
    editor === 'vscode'
      ? tp.ideEditorVsCode
      : editor === 'vscode-insiders'
        ? tp.ideEditorVsCodeInsiders
        : tp.ideEditorAntigravity;

  const connectButtonLabel =
    editor === 'vscode'
      ? tp.btnConnectVsCode
      : editor === 'vscode-insiders'
        ? tp.btnConnectVsCodeInsiders
        : tp.btnConnectAntigravity;

  const cliInstallCommand = vsixCliCommand(editor);
  const activeDeepLink = made ? deepLinkForEditor(made.deepLinks, editor) : null;
  const latestDevice = latestActiveDevice(devices);
  const deviceCountText =
    activeDevices === 1
      ? tp.step3StatusDeviceCountOne
      : fill(tp.step3StatusDeviceCountMany, { n: activeDevices });

  const step1Note =
    vsix?.available || formattedVersion ? (
      <span className="inline-flex flex-wrap items-center gap-2">
        {formattedVersion ? (
          <Chip tone="blue" className="font-mono-tabular">
            <span data-testid="portal-vsix-version-tag">{formattedVersion}</span>
          </Chip>
        ) : null}
        {vsix?.available ? (
          <span>
            {tp.vsixReadyTag}
            {vsix.sizeBytes ? ` · ${fileSize(vsix.sizeBytes)}` : ''}
          </span>
        ) : null}
      </span>
    ) : null;

  const safeMarketplaceUrl = safeHttpUrl(marketplaceUrl);
  const rawVsixUrl = vsix?.downloadUrl ?? `${setupUrl}/extension.vsix`;
  const isLoopbackHttp = (u: string) => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(u.trim());
  const safeVsixUrl = isSafeRelativePath(rawVsixUrl)
    ? rawVsixUrl.trim()
    : safeHttpUrl(rawVsixUrl, { allowHttp: isLoopbackHttp(rawVsixUrl) });
  const safeChecksumsUrl = isSafeRelativePath(checksumsUrl)
    ? checksumsUrl.trim()
    : safeHttpUrl(checksumsUrl, { allowHttp: isLoopbackHttp(checksumsUrl) });

  return (
    <div data-testid="portal-channel-panel-ide_extension" className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="text-small font-medium text-mid">{tp.ideEditorLabel}</span>
          <Segmented
            label={tp.ideEditorAria}
            testId="portal-ide-editor-selector"
            value={editor}
            onChange={handleSelectEditor}
            options={[
              { id: 'antigravity', label: tp.ideEditorAntigravity, testId: 'portal-ide-editor-antigravity' },
              { id: 'vscode', label: tp.ideEditorVsCode, testId: 'portal-ide-editor-vscode' },
              {
                id: 'vscode-insiders',
                label: tp.ideEditorVsCodeInsiders,
                testId: 'portal-ide-editor-vscode-insiders',
              },
            ]}
          />
        </div>
        <span className="text-caption text-muted">{tp.connectSteps}</span>
      </div>

      {fromExtension ? (
        <p
          data-testid="portal-from-extension-note"
          className="rounded-xl border border-accent-border bg-accent-subtle px-3.5 py-2 text-small text-ink"
        >
          {tp.ideFromExtensionNote}
        </p>
      ) : null}

      <div className="grid grid-cols-1 gap-x-8 gap-y-6 lg:grid-cols-2">
        <Step number={1} title={tp.step1InstallExtension} note={step1Note}>
          {preconfiguredHost || autoUpdatesOn ? (
            <div data-testid="portal-vsix-security-chips" className="flex flex-wrap items-center gap-2">
              {preconfiguredHost ? (
                <Chip tone="good" icon={ShieldCheck} className="max-w-full">
                  <span data-testid="portal-vsix-preconfigured-chip">
                    {fill(tp.hostPinnedForHost, { host: preconfiguredHost })}
                  </span>
                </Chip>
              ) : null}
              {autoUpdatesOn ? (
                <Chip tone="good" icon={RefreshCw} className="max-w-full">
                  <span data-testid="portal-vsix-autoupdate-chip">{tp.autoUpdatesInIde}</span>
                </Chip>
              ) : null}
            </div>
          ) : null}
          <p className="text-small text-mid">{marketplaceUrl ? tp.ideMarketplaceDesc : tp.ideOfflineDesc}</p>
          <div className="flex flex-wrap gap-2">
            {safeMarketplaceUrl ? (
              <a
                href={safeMarketplaceUrl}
                target="_blank"
                rel={EXTERNAL_LINK_REL}
                data-testid="btn-open-vsx-marketplace"
                className="ledger-btn-secondary"
              >
                <ExternalLink className="size-3.5" aria-hidden="true" />
                {tp.btnInstallOpenVsx}
              </a>
            ) : null}
            {(vsix && !vsix.available) || !safeVsixUrl ? (
              <button type="button" disabled data-testid="btn-download-vsix" className="ledger-btn-secondary">
                <Download className="size-3.5" aria-hidden="true" />
                {marketplaceUrl ? tp.btnDownloadVsix : tp.btnDownloadFullVsix}
              </button>
            ) : (
              <a
                href={safeVsixUrl}
                download="agy-connect.vsix"
                data-testid="btn-download-vsix"
                className="ledger-btn-secondary"
              >
                <Download className="size-3.5" aria-hidden="true" />
                {marketplaceUrl ? tp.btnDownloadVsix : tp.btnDownloadFullVsix}
              </a>
            )}
          </div>
          {vsix && !vsix.available ? <p className="text-small text-warn">{tp.fileMissing}</p> : null}

          <p data-testid="portal-vsix-gui-install" className="text-caption text-muted">
            <span className="font-medium text-mid">{fill(tp.vsixGuiInstallLabel, { editor: editorLabel })}</span>{' '}
            {tp.vsixGuiInstallSteps}
          </p>

          <Command
            title={fill(tp.vsixCliInstallTitle, { editor: editorLabel })}
            value={cliInstallCommand}
            copy={copy}
            testId="portal-vsix-cli-install"
            copyTestId="btn-copy-vsix-cli-install"
          />

          {checksumSha256 ? (
            <div className="flex flex-wrap items-center gap-x-3 text-caption text-muted">
              <span title={checksumSha256} className="font-mono-tabular">
                SHA-256: {checksumSha256.slice(0, 16)}…
              </span>
              <CopyButton quiet value={checksumSha256} copy={copy} label={tp.copySha256} />
              {safeChecksumsUrl ? (
                <a href={safeChecksumsUrl} target="_blank" rel={EXTERNAL_LINK_REL} className={linkClass}>
                  checksums.txt
                </a>
              ) : null}
            </div>
          ) : null}
        </Step>

        <Step number={2} title={tp.step2ConnectEditor} note={tp.singleUseCodeTag}>
          <p className="text-small text-mid">{fill(tp.ideConnectEditorDesc, { editor: editorLabel })}</p>
          <div className="space-y-2">
            <button
              type="button"
              id="btn-connect-ide-1click"
              data-testid="btn-connect-ide-1click"
              aria-busy={link.busy === 'ide' || undefined}
              disabled={link.busy !== null || !allowed}
              onClick={() => void link.connect('ide', true, editor)}
              className={activeDevices === 0 ? 'ledger-btn-primary' : 'ledger-btn-secondary'}
            >
              {link.busy === 'ide' ? null : <Link2 className="size-3.5" aria-hidden="true" />}
              {link.busy === 'ide' ? tp.btnMintingLink : connectButtonLabel}
            </button>
            <p data-testid="portal-ide-sidebar-hint" className="text-caption text-muted">
              {tp.ideSidebarConnectHint}
            </p>
          </div>

          {made && activeDeepLink ? (
            <div
              data-testid="portal-bootstrap-fallback-ide"
              className="anim-fade space-y-2.5 rounded-xl border border-line bg-paper p-3.5 text-small [--d:0ms]"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-ink">{tp.ideFallbackHeading}</span>
                <span className="font-mono-tabular text-caption text-muted">
                  {copy.common.expires} {format.time(made.expiresAt)}
                </span>
              </div>
              <p className="text-mid">
                <Marked text={tp.ideFallbackDesc} />
              </p>
              <div className="flex items-center gap-2">
                <code
                  data-testid="portal-ide-fallback-deeplink"
                  title={activeDeepLink}
                  className="min-w-0 flex-1 truncate rounded-lg border border-line bg-card px-2.5 py-1.5 text-caption text-ink"
                >
                  {activeDeepLink}
                </code>
                <PrimaryCopyButton
                  value={activeDeepLink}
                  label={tp.btnCopyDeepLink}
                  copiedLabel={tp.deepLinkCopied}
                  testId="btn-copy-ide-deeplink"
                />
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <CopyButton
                  value={made.bootstrapCode}
                  copy={copy}
                  label={tp.btnCopyCode}
                  testId="btn-copy-ide-code"
                />
                <span className="text-caption text-muted">{tp.ideFallbackCodeNote}</span>
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-0.5 text-caption">
                <a
                  href={made.deepLinks.antigravityIde}
                  data-testid="btn-open-antigravity-deeplink"
                  className={linkClass}
                >
                  {tp.btnLaunchAntigravityAgain}
                </a>
                <a
                  href={deepLinkForEditor(made.deepLinks, 'vscode')}
                  data-testid="btn-open-vscode-deeplink"
                  className={linkClass}
                >
                  {tp.btnLaunchVsCode}
                </a>
                <a
                  href={deepLinkForEditor(made.deepLinks, 'vscode-insiders')}
                  data-testid="btn-open-vscode-insiders-deeplink"
                  className={linkClass}
                >
                  {tp.btnLaunchVsCodeInsiders}
                </a>
              </div>
            </div>
          ) : null}
        </Step>

        <div data-testid="portal-ide-step3" className="border-t border-line pt-5 lg:col-span-2">
          <Step number={3} title={tp.step3StartUsingTools} note={tp.step3LocalProxyTag}>
            <p className="text-small text-mid">{tp.step3IdeIntro}</p>
            <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
              <div
                data-testid="portal-step3-editor-guide"
                className="min-w-0 space-y-2 rounded-xl border border-line bg-paper px-3.5 py-3"
              >
                <p className="flex items-center gap-1.5 text-small font-semibold text-ink">
                  <CodeXml className="size-3.5 text-plot" strokeWidth={1.75} aria-hidden="true" />
                  {tp.step3InEditorTitle}
                </p>
                <p className="text-small text-mid">{tp.step3InEditorBody}</p>
                <p
                  data-testid="portal-step3-auto-restore"
                  className="flex items-start gap-1.5 border-t border-line pt-2 text-caption text-muted"
                >
                  <Undo2 className="mt-0.5 size-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
                  <span>{tp.step3AutoRestoreNote}</span>
                </p>
              </div>
              <div data-testid="portal-step3-cli-guide" className="min-w-0 space-y-2">
                <Command
                  title={tp.step3InTerminalTitle}
                  value={IDE_CLI_QUICKSTART}
                  copy={copy}
                  testId="portal-step3-cli-quickstart"
                  copyTestId="btn-copy-step3-cli-quickstart"
                />
                <p
                  data-testid="portal-step3-integrated-terminal-note"
                  className="flex items-start gap-1.5 text-caption text-muted"
                >
                  <Terminal className="mt-0.5 size-3.5 shrink-0 text-plot" strokeWidth={1.75} aria-hidden="true" />
                  <span>{tp.step3IntegratedTerminalNote}</span>
                </p>
              </div>
            </div>

            <div
              data-testid="portal-step3-connection-status"
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-paper px-3.5 py-2.5"
            >
              {activeDevices > 0 ? (
                <>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <Chip tone="good" icon={CheckCircle2}>
                      <span data-testid="portal-step3-status-pill">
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
                      data-testid="btn-check-connection"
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
                    <span data-testid="portal-step3-status-pill">{tp.step3StatusWaitingEditor}</span>
                  </Chip>
                  {onRefreshDevices ? (
                    <button
                      type="button"
                      data-testid="btn-check-connection"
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
          </Step>
        </div>
      </div>
    </div>
  );
}
