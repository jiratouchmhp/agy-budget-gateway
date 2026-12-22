import { useEffect, useMemo, useState } from 'react';
import type {
  IssueKeyResponse,
  IssuedKey,
  PrimaryDistributionChannel,
  SelfBootstrapResponse,
  SetupManifestArtifact,
  SetupManifestResponse,
  TokenExchangeResponse,
  UserNode,
} from '@agy/shared';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  RefreshCw,
} from 'lucide-react';
import {
  createSelfBootstrap,
  exchangeOidcToken,
  getMdmConfig,
  issuePersonalKey,
  revokePersonalKey,
} from '../../api/client';
import type { PortalCopy, PortalLocale } from '../../i18n/portalCopy';
import { formatDateTime } from '../../utils/format';
import { StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { Section } from '../ui/Page';

function formatExpiry(iso: string, locale: PortalLocale): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return formatDateTime(iso);
  return new Intl.DateTimeFormat(locale === 'th' ? 'th-TH' : 'en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

type DesktopOsTab = 'macos' | 'windows' | 'linux' | 'jetbrains';
type ShellScriptOsTab = 'unix' | 'windows';
type SetupOsTab = 'unix' | 'windows' | 'jetbrains';
type MonitorCmdKey = 'usage' | 'once' | 'shellInit';

function detectClientOs(): 'macos' | 'windows' | 'linux' {
  if (typeof navigator === 'undefined') return 'macos';
  const navWithUaData = navigator as Navigator & { userAgentData?: { platform?: string } };
  const rawPlatform = (
    navWithUaData.userAgentData?.platform ||
    navigator.userAgent ||
    ''
  ).toLowerCase();
  if (rawPlatform.includes('win')) return 'windows';
  if (rawPlatform.includes('mac') || rawPlatform.includes('darwin')) return 'macos';
  return 'linux';
}

function formatArtifactBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

function formatDesktopArtifactLabel(artifact: SetupManifestArtifact): string {
  switch (artifact.id) {
    case 'macos-pkg':
      return 'macOS Universal (.pkg)';
    case 'windows-msi':
      return 'Windows x64 (.msi)';
    case 'windows-arm64-msi':
      return 'Windows ARM64 (.msi)';
    case 'linux-deb':
      return 'Debian / Ubuntu x64 (.deb)';
    case 'linux-arm64-deb':
      return 'Debian / Ubuntu ARM64 (.deb)';
    case 'linux-rpm':
      return 'RHEL / Fedora x64 (.rpm)';
    case 'linux-arm64-rpm':
      return 'RHEL / Fedora ARM64 (.rpm)';
    case 'binary-darwin-arm64':
      return 'macOS Apple Silicon (arm64)';
    case 'binary-darwin-amd64':
      return 'macOS Intel (amd64)';
    case 'binary-windows-amd64':
      return 'Windows x64 (.exe)';
    case 'binary-windows-arm64':
      return 'Windows ARM64 (.exe)';
    case 'binary-linux-amd64':
      return 'Linux x64 (amd64)';
    case 'binary-linux-arm64':
      return 'Linux ARM64 (arm64)';
    default:
      return artifact.filename;
  }
}

function launchCustomProtocolUrl(url: string) {
  if (typeof document === 'undefined') return;
  const link = document.createElement('a');
  link.href = url;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

export interface ConnectLaptopSectionProps {
  user: UserNode;
  activeDeviceCount: number;
  setupManifest: SetupManifestResponse | null;
  gatewayUrl: string;
  controlPlaneUrl: string;
  brokerPublicUrl: string;
  setupBaseUrl: string;
  hostedCloudIdeUrl: string;
  extensionMarketplaceUrl: string;
  channelFlags: {
    ideExtension: boolean;
    desktopInstaller: boolean;
    browserWorkspace: boolean;
    pipeToShell: boolean;
  };
  primaryChannel: PrimaryDistributionChannel;
  zeroExposureEnabled: boolean;
  showLegacyKeys: boolean;
  isDemoSeed: boolean;
  effectiveModels: Array<{
    modelId: string;
    displayName: string;
    provider: string;
    tier: string;
  }>;
  userKeys: IssuedKey[];
  onRefreshKeys: () => Promise<void>;
  locale: PortalLocale;
  copy: PortalCopy;
}

export function ConnectLaptopSection({
  user,
  activeDeviceCount,
  setupManifest,
  gatewayUrl,
  controlPlaneUrl,
  brokerPublicUrl,
  setupBaseUrl,
  hostedCloudIdeUrl,
  extensionMarketplaceUrl,
  channelFlags,
  primaryChannel,
  zeroExposureEnabled,
  showLegacyKeys,
  isDemoSeed,
  effectiveModels,
  userKeys,
  onRefreshKeys,
  locale,
  copy,
}: ConnectLaptopSectionProps) {
  const { pushToast } = useToast();
  const tp = copy.portal;

  const hasActiveDevices = activeDeviceCount > 0;
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null);
  const isExpanded = expandedOverride !== null ? expandedOverride : !hasActiveDevices;

  // Put recommended/primary channel first so the best path is always shown first
  const enabledChannels = useMemo<PrimaryDistributionChannel[]>(() => {
    const raw: PrimaryDistributionChannel[] = [];
    if (channelFlags.ideExtension) raw.push('ide_extension');
    if (channelFlags.desktopInstaller) raw.push('desktop_installer');
    if (channelFlags.browserWorkspace && hostedCloudIdeUrl) raw.push('browser_workspace');
    if (channelFlags.pipeToShell) raw.push('pipe_to_shell');
    raw.sort((a, b) => (a === primaryChannel ? -1 : b === primaryChannel ? 1 : 0));
    return raw;
  }, [channelFlags, hostedCloudIdeUrl, primaryChannel]);

  const [activeChannel, setActiveChannel] = useState<PrimaryDistributionChannel>(
    enabledChannels[0] ?? primaryChannel,
  );
  const [userPickedChannel, setUserPickedChannel] = useState(false);

  useEffect(() => {
    if (enabledChannels.length === 0) return;
    if (!userPickedChannel || !enabledChannels.includes(activeChannel)) {
      setActiveChannel(enabledChannels[0]);
    }
  }, [enabledChannels, activeChannel, userPickedChannel]);

  const [desktopOs, setDesktopOs] = useState<DesktopOsTab>(() => detectClientOs());
  const [shellOs, setShellOs] = useState<ShellScriptOsTab>(() =>
    detectClientOs() === 'windows' ? 'windows' : 'unix',
  );
  const [bootstrappingTarget, setBootstrappingTarget] = useState<'ide' | 'desktop' | null>(null);
  const [selfBootstrap, setSelfBootstrap] = useState<{
    target: 'ide' | 'desktop';
    data: SelfBootstrapResponse;
  } | null>(null);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [revertOpen, setRevertOpen] = useState(false);
  const [monitorOpen, setMonitorOpen] = useState(false);

  // Legacy static keys & local Python helper (strictly hidden inside collapsed disclosure & gated by policy)
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [keyAlias, setKeyAlias] = useState('laptop-antigravity');
  const [durationDays, setDurationDays] = useState('30');
  const [issuingKey, setIssuingKey] = useState(false);
  const [issuedResult, setIssuedResult] = useState<IssueKeyResponse | null>(null);
  const [setupOs, setSetupOs] = useState<SetupOsTab>('unix');
  const [downloadingMdm, setDownloadingMdm] = useState<'phase1' | 'phase2' | null>(null);
  const [exchanging, setExchanging] = useState(false);
  const [brokerResult, setBrokerResult] = useState<TokenExchangeResponse | null>(null);

  useEffect(() => {
    setIssuedResult(null);
    setBrokerResult(null);
    setSelfBootstrap(null);
  }, [user.userId]);

  function copyText(id: string, value: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(value);
    }
    setCopiedId(id);
    window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
  }

  async function handleOneClickConnect(target: 'ide' | 'desktop', launchProtocol = true) {
    setBootstrappingTarget(target);
    setBootstrapError(null);
    try {
      const res = await createSelfBootstrap();
      setSelfBootstrap({ target, data: res });
      if (launchProtocol) {
        const deepLinkUrl =
          target === 'ide' ? res.deepLinks.antigravityIde : res.deepLinks.desktopApp;
        launchCustomProtocolUrl(deepLinkUrl);
      }
      pushToast({
        variant: 'success',
        title:
          target === 'ide'
            ? tp.btnConnectIde
            : launchProtocol
              ? tp.btnConnectDesktop
              : tp.btnGenerateCliLogin,
        description: tp.toastBootstrapOk,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : tp.toastBootstrapErrTitle;
      setBootstrapError(msg);
      pushToast({ variant: 'error', title: tp.toastBootstrapErrTitle, description: msg });
    } finally {
      setBootstrappingTarget(null);
    }
  }

  async function handleGenerateKey(e: React.FormEvent) {
    e.preventDefault();
    setIssuingKey(true);
    try {
      const res = await issuePersonalKey({
        userId: user.userId,
        alias: keyAlias.trim() || 'laptop-antigravity',
        durationDays: Math.max(1, Math.min(90, Math.round(Number(durationDays) || 30))),
      });
      setIssuedResult(res);
      pushToast({
        variant: 'success',
        title: tp.toastKeyIssuedTitle,
        description: tp.toastKeyIssuedDesc,
      });
      await onRefreshKeys();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not create key',
        description: err instanceof Error ? err.message : 'Unable to create key',
      });
    } finally {
      setIssuingKey(false);
    }
  }

  async function handleRevokeKey(keyId: string) {
    try {
      await revokePersonalKey(keyId);
      pushToast({
        variant: 'info',
        title: tp.toastKeyRevokedTitle,
        description: tp.toastKeyRevokedDesc,
      });
      await onRefreshKeys();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not revoke key',
        description: err instanceof Error ? err.message : 'Unable to revoke key',
      });
    }
  }

  async function handleDownloadMdm(profile: 'phase1' | 'phase2') {
    setDownloadingMdm(profile);
    try {
      const cfg = await getMdmConfig(profile);
      const blob = new Blob([`${JSON.stringify(cfg, null, 2)}\n`], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = profile === 'phase1' ? 'admin_settings.json' : 'admin_settings.local-helper.json';
      a.click();
      URL.revokeObjectURL(url);
      pushToast({ variant: 'success', title: `Downloaded ${a.download}` });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Download failed',
        description: err instanceof Error ? err.message : 'Unable to fetch MDM config',
      });
    } finally {
      setDownloadingMdm(null);
    }
  }

  async function handleTestExchange() {
    setExchanging(true);
    try {
      const demoPrefix = user.idpProvider === 'gcp_cloud_identity' ? 'gcp-demo' : 'entra-demo';
      const res = await exchangeOidcToken({
        userId: user.userId,
        email: user.email,
        idpProvider: user.idpProvider,
        oidcToken: `${demoPrefix}:${user.email}`,
      });
      setBrokerResult(res);
      pushToast({
        variant: 'success',
        title: tp.toastExchangeTitle,
        description: tp.toastExchangeDesc,
      });
      await onRefreshKeys();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Token exchange failed',
        description: err instanceof Error ? err.message : 'Unable to complete token exchange',
      });
    } finally {
      setExchanging(false);
    }
  }

  const checksumsUrl = setupManifest?.checksumsUrl ?? `${setupBaseUrl}/checksums.txt`;
  const manifestArtifacts = setupManifest?.artifacts ?? [];
  const vsixArtifact =
    manifestArtifacts.find((a) => a.kind === 'vsix' || a.id === 'extension-vsix') ?? null;
  const vsixDownloadUrl = vsixArtifact?.downloadUrl ?? `${setupBaseUrl}/extension.vsix`;

  const desktopInstallersForOs =
    desktopOs === 'jetbrains'
      ? []
      : manifestArtifacts.filter(
          (a) => a.kind === 'installer' && a.os === desktopOs && a.available,
        );
  const desktopBinariesForOs =
    desktopOs === 'jetbrains'
      ? []
      : manifestArtifacts.filter((a) => a.kind === 'binary' && a.os === desktopOs && a.available);
  const hasNativeDesktopInstaller = desktopInstallersForOs.length > 0;
  const primaryBinaryForOs = desktopBinariesForOs[0] ?? null;

  const binaryTwoLineSetup = primaryBinaryForOs
    ? desktopOs === 'windows'
      ? `.\\${primaryBinaryForOs.filename} login --broker-url "${brokerPublicUrl}" --gateway-url "${gatewayUrl}"`
      : `chmod +x ./${primaryBinaryForOs.filename}\n./${primaryBinaryForOs.filename} login --broker-url "${brokerPublicUrl}" --gateway-url "${gatewayUrl}"`
    : desktopOs === 'windows'
      ? `.\\agy-connect.exe login --broker-url "${brokerPublicUrl}" --gateway-url "${gatewayUrl}"`
      : `chmod +x ./agy-connect\n./agy-connect login --broker-url "${brokerPublicUrl}" --gateway-url "${gatewayUrl}"`;

  const jetBrainsEnvCommand = 'agy-connect env --format jetbrains';
  const shellInstallCmd =
    shellOs === 'windows'
      ? `irm "${setupBaseUrl}/install.ps1" | iex`
      : `curl -fsSL "${setupBaseUrl}/install.sh" | bash`;
  const shellUninstallCmd =
    shellOs === 'windows'
      ? `irm "${setupBaseUrl}/uninstall.ps1" | iex`
      : `curl -fsSL "${setupBaseUrl}/uninstall.sh" | bash`;
  const revertCliCmd = 'agy-connect revert --yes';

  const ideVsCodeDeepLink = selfBootstrap
    ? selfBootstrap.data.deepLinks.vscode ||
      selfBootstrap.data.deepLinks.antigravityIde.replace(/^antigravity:\/\//i, 'vscode://')
    : '';
  const desktopFallbackCliCmd = selfBootstrap
    ? `agy-connect login --broker-url "${selfBootstrap.data.brokerUrl}" --gateway-url "${selfBootstrap.data.gatewayUrl}" --code "${selfBootstrap.data.bootstrapCode}"`
    : '';

  const effectiveModelIds = effectiveModels.map((m) => m.modelId);
  const flashLiteIds = effectiveModels.filter((m) => m.tier === 'flash_lite').map((m) => m.modelId);
  const flashIds = effectiveModels.filter((m) => m.tier === 'flash').map((m) => m.modelId);
  const proIds = effectiveModels
    .filter((m) => m.tier === 'pro' || m.tier === 'frontier')
    .map((m) => m.modelId);
  const defaultFlash = flashIds[0] ?? flashLiteIds[0] ?? effectiveModelIds[0] ?? 'gemini-4-hydrogen';
  const defaultFlashLite = flashLiteIds[0] ?? defaultFlash;
  const defaultPro = proIds[0] ?? effectiveModelIds[effectiveModelIds.length - 1] ?? defaultFlash;
  const activeKeyToken = issuedResult?.apiKey ?? 'sk-agy-xxxxxxxxxxxxxxxxxxxxxxxx';

  const legacyCommands: Record<SetupOsTab, { label: string; code: string }> = {
    unix: {
      label: 'macOS / Linux',
      code: `bash client/setup/setup_laptop_unix.sh \\\n  --gateway-url "${gatewayUrl}" \\\n  --api-key "${activeKeyToken}" \\\n  --profile ~/.zshrc`,
    },
    windows: {
      label: 'Windows',
      code: `.\\client\\setup\\setup_laptop_windows.ps1 \`\n  -GatewayUrl "${gatewayUrl}" \`\n  -ApiKey "${activeKeyToken}"`,
    },
    jetbrains: {
      label: 'JetBrains / Zed',
      code: [
        `AGY_LLM_GATEWAY_URL=${gatewayUrl}`,
        `AGY_LLM_GATEWAY_API_KEY=${activeKeyToken}`,
        `AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai`,
        `AGY_LLM_GATEWAY_MODELS=${effectiveModelIds.join(',') || defaultFlash}`,
      ].join('\n'),
    },
  };

  const pythonHelperCommand = [
    `AGY_CONTROL_PLANE_URL="${controlPlaneUrl}" \\`,
    `AGY_REMOTE_GATEWAY_URL="${gatewayUrl}" \\`,
    `python3 client/loopback_helper/agy_auth_helper.py`,
  ].join('\n');

  function handleDownloadUserConfigJson() {
    const configModelList =
      effectiveModels.length > 0
        ? effectiveModels.map((m) => ({
            modelId: m.modelId,
            displayName: m.displayName,
            provider: m.provider,
            supportsThinking: m.tier !== 'flash_lite',
          }))
        : [
            {
              modelId: defaultFlash,
              displayName: defaultFlash,
              provider: 'google',
              supportsThinking: true,
            },
          ];
    const userCfg = {
      gateway: {
        enabled: true,
        url: gatewayUrl,
        apiKey: activeKeyToken,
        wireProtocol: 'genai',
        routeWebFetch: false,
      },
      models: {
        defaultModelId: defaultFlash,
        list: configModelList,
        tiers: {
          flashLite: flashLiteIds.length > 0 ? flashLiteIds : [defaultFlashLite],
          flash: flashIds.length > 0 ? flashIds : [defaultFlash],
          pro: proIds.length > 0 ? proIds : [defaultPro],
        },
      },
    };
    const blob = new Blob([`${JSON.stringify(userCfg, null, 2)}\n`], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'config.json';
    a.click();
    URL.revokeObjectURL(url);
    pushToast({ variant: 'success', title: 'Downloaded config.json' });
  }

  const monitorCommands: Array<{ id: MonitorCmdKey; label: string; cmd: string }> = [
    { id: 'usage', label: tp.monitorCmdUsage, cmd: 'agy-connect usage' },
    { id: 'once', label: tp.monitorCmdOnce, cmd: 'agy-connect usage --once' },
    { id: 'shellInit', label: tp.monitorCmdShellInit, cmd: 'eval "$(agy-connect shell-init zsh)"' },
  ];

  return (
    <div className="space-y-6">
      {zeroExposureEnabled ? (
        <Section
          title={tp.connectCardTitle}
          hint={isExpanded ? tp.connectCardSubtitle : undefined}
          action={
            hasActiveDevices && isExpanded ? (
              <button
                type="button"
                data-testid="portal-connect-collapse-btn"
                onClick={() => setExpandedOverride(false)}
                className="rounded text-small font-medium text-mid hover:text-ink"
              >
                {tp.hideSetup}
              </button>
            ) : null
          }
          testId="portal-zero-exposure-connect"
        >
          {hasActiveDevices && !isExpanded ? (
            <button
              type="button"
              id="portal-connect-summary-toggle"
              data-testid="portal-connect-summary-bar"
              aria-expanded={false}
              onClick={() => setExpandedOverride(true)}
              className="flex w-full flex-wrap items-center justify-between gap-3 border-y border-line py-3.5 text-left transition-colors hover:bg-surface-hover"
            >
              <span className="text-body text-ink">
                <strong className="font-semibold">
                  {tp.connectedSummaryPrefix} {activeDeviceCount}{' '}
                  {activeDeviceCount === 1 ? tp.connectedDeviceSingular : tp.connectedDevicePlural}
                </strong>
                {' · '}
                <span className="font-medium text-plot">{tp.addAnotherDevice}</span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden="true" />
            </button>
          ) : (
            <div className="space-y-4">
              {enabledChannels.length === 0 ? (
                <p
                  data-testid="portal-no-distribution-channels"
                  className="border-y border-line py-4 text-body text-mid"
                >
                  {tp.noChannelsEnabled}
                </p>
              ) : (
                <div className="space-y-4">
                  {/* Channel tabs */}
                  <div
                    role="tablist"
                    aria-label={tp.connectCardTitle}
                    data-testid="portal-connect-channel-tabs"
                    className="no-scrollbar flex gap-6 overflow-x-auto border-b border-line"
                  >
                    {enabledChannels.map((channel) => {
                      const isActive = activeChannel === channel;
                      const isPrimary = primaryChannel === channel;
                      const label =
                        channel === 'ide_extension'
                          ? tp.channelIdeExtension
                          : channel === 'desktop_installer'
                            ? tp.channelDesktopInstaller
                            : channel === 'browser_workspace'
                              ? tp.channelBrowserWorkspace
                              : tp.channelShellScript;
                      const badge =
                        channel === 'ide_extension' && isPrimary
                          ? tp.badgeRecommended
                          : isPrimary
                            ? tp.badgePrimary
                            : channel === 'browser_workspace'
                              ? tp.badgeZeroInstall
                              : channel === 'pipe_to_shell'
                                ? tp.badgeInternalOnly
                                : null;
                      return (
                        <button
                          key={channel}
                          type="button"
                          id={`portal-channel-tab-${channel}`}
                          data-testid={`portal-channel-tab-${channel}`}
                          role="tab"
                          aria-selected={isActive}
                          onClick={() => {
                            setActiveChannel(channel);
                            setUserPickedChannel(true);
                          }}
                          className={`-mb-px inline-flex shrink-0 items-center gap-2 border-b-2 pt-2 pb-2.5 text-body font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
                            isActive
                              ? 'border-plot text-ink'
                              : 'border-transparent text-mid hover:border-line-strong hover:text-ink'
                          }`}
                        >
                          <span>{label}</span>
                          {badge ? (
                            <span className="rounded-full bg-well px-2 py-0.5 text-caption font-medium text-mid">
                              {badge}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>

                  {bootstrapError ? (
                    <div
                      role="alert"
                      className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
                    >
                      {bootstrapError}
                    </div>
                  ) : null}

                  {/* Channel 1: IDE Extension */}
                  {activeChannel === 'ide_extension' ? (
                    <div
                      data-testid="portal-channel-panel-ide_extension"
                      className="grid grid-cols-1 gap-6 border-b border-line pb-5 lg:grid-cols-2"
                    >
                      <div className="space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h3 className="text-body font-semibold text-ink">
                            {tp.step1InstallExtension}
                          </h3>
                          {vsixArtifact?.available ? (
                            <span className="font-mono-tabular text-caption text-muted">
                              {tp.vsixReadyTag} · {formatArtifactBytes(vsixArtifact.sizeBytes)}
                            </span>
                          ) : null}
                        </div>
                        <p className="text-small text-mid">
                          {extensionMarketplaceUrl ? tp.ideMarketplaceDesc : tp.ideOfflineDesc}
                        </p>
                        <div className="flex flex-wrap items-center gap-2">
                          {extensionMarketplaceUrl ? (
                            <a
                              href={extensionMarketplaceUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              data-testid="btn-open-vsx-marketplace"
                              className="ledger-btn-secondary"
                            >
                              <ExternalLink className="size-3.5" aria-hidden="true" />
                              {tp.btnInstallOpenVsx}
                            </a>
                          ) : null}
                          <a
                            href={vsixDownloadUrl}
                            download="agy-connect.vsix"
                            data-testid="btn-download-vsix"
                            className="ledger-btn-secondary"
                          >
                            <Download className="size-3.5" aria-hidden="true" />
                            {extensionMarketplaceUrl ? tp.btnDownloadVsix : tp.btnDownloadFullVsix}
                          </a>
                        </div>
                        {!extensionMarketplaceUrl ? (
                          <ol className="list-decimal space-y-1 pl-4 text-caption text-mid">
                            <li>
                              {tp.vsixStep1} (<code>Cmd+Shift+X</code> / <code>Ctrl+Shift+X</code>).
                            </li>
                            <li>
                              {tp.vsixStep2Prefix} <code>...</code> {tp.vsixStep2Middle}{' '}
                              <code>agy-connect.vsix</code>.
                            </li>
                          </ol>
                        ) : null}
                        {vsixArtifact?.sha256 ? (
                          <div className="flex flex-wrap items-center gap-3 text-caption text-muted">
                            <span title={vsixArtifact.sha256} className="font-mono-tabular">
                              SHA-256: {vsixArtifact.sha256.slice(0, 16)}…
                            </span>
                            <button
                              type="button"
                              onClick={() => copyText('vsix-sha', vsixArtifact.sha256!)}
                              className="font-medium text-plot hover:underline"
                            >
                              {copiedId === 'vsix-sha' ? copy.common.copied : tp.copySha256}
                            </button>
                            <a
                              href={checksumsUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="font-mono-tabular text-plot hover:underline"
                            >
                              checksums.txt
                            </a>
                          </div>
                        ) : null}
                      </div>

                      <div className="space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h3 className="text-body font-semibold text-ink">
                            {tp.step2OneClickConnect}
                          </h3>
                          <span className="text-caption text-muted">{tp.singleUseCodeTag}</span>
                        </div>
                        <p className="text-small text-mid">{tp.ideConnectDesc}</p>
                        <div>
                          <button
                            type="button"
                            id="btn-connect-ide-1click"
                            data-testid="btn-connect-ide-1click"
                            disabled={bootstrappingTarget !== null || user.userStatus !== 'active'}
                            onClick={() => void handleOneClickConnect('ide', true)}
                            className="ledger-btn-secondary"
                          >
                            {bootstrappingTarget === 'ide' ? tp.btnMintingLink : tp.btnConnectIde}
                          </button>
                        </div>

                        {selfBootstrap && selfBootstrap.target === 'ide' ? (
                          <div
                            data-testid="portal-bootstrap-fallback-ide"
                            className="space-y-2 rounded-lg border border-line bg-paper p-3 text-caption"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-semibold text-ink">{tp.fallbackHeading}</span>
                              <span className="font-mono-tabular text-muted">
                                {copy.common.expires}{' '}
                                {formatExpiry(selfBootstrap.data.expiresAt, locale)}
                              </span>
                            </div>
                            <p className="text-mid">{tp.ideFallbackDesc}</p>
                            <p className="font-code font-medium text-ink">
                              {tp.ideFallbackCommandName}
                            </p>
                            <div className="flex items-center gap-2">
                              <code
                                data-testid="portal-ide-fallback-deeplink"
                                className="min-w-0 flex-1 truncate rounded border border-line bg-card px-2 py-1 text-caption text-ink"
                              >
                                {selfBootstrap.data.deepLinks.antigravityIde}
                              </code>
                              <button
                                type="button"
                                data-testid="btn-copy-ide-deeplink"
                                onClick={() =>
                                  copyText('ide-link', selfBootstrap.data.deepLinks.antigravityIde)
                                }
                                className="ledger-btn-secondary shrink-0 px-2.5 py-1 text-caption"
                              >
                                {copiedId === 'ide-link' ? tp.deepLinkCopied : tp.btnCopyDeepLink}
                              </button>
                            </div>
                            <div className="flex flex-wrap items-center gap-3 pt-1">
                              <a
                                href={selfBootstrap.data.deepLinks.antigravityIde}
                                className="font-medium text-plot hover:underline"
                              >
                                {tp.btnLaunchAntigravityAgain}
                              </a>
                              <a
                                href={ideVsCodeDeepLink}
                                data-testid="btn-open-vscode-deeplink"
                                className="font-medium text-plot hover:underline"
                              >
                                {tp.btnLaunchVsCode}
                              </a>
                              <button
                                type="button"
                                onClick={() =>
                                  copyText('ide-code', selfBootstrap.data.bootstrapCode)
                                }
                                className="font-medium text-mid hover:text-ink"
                              >
                                {copiedId === 'ide-code' ? copy.common.copied : tp.btnCopyCode}
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ) : null}

                  {/* Channel 2: Desktop Installer */}
                  {activeChannel === 'desktop_installer' ? (
                    <div
                      data-testid="portal-channel-panel-desktop_installer"
                      className="space-y-4 border-b border-line pb-5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div
                          role="tablist"
                          aria-label="Operating system"
                          className="inline-flex max-w-full overflow-x-auto rounded-lg border border-line bg-well p-0.5"
                        >
                          {(
                            [
                              { id: 'macos' as DesktopOsTab, label: 'macOS' },
                              { id: 'windows' as DesktopOsTab, label: 'Windows' },
                              { id: 'linux' as DesktopOsTab, label: 'Linux' },
                              { id: 'jetbrains' as DesktopOsTab, label: 'JetBrains / Zed' },
                            ] as const
                          ).map((tab) => (
                            <button
                              key={tab.id}
                              type="button"
                              id={`portal-desktop-os-${tab.id}`}
                              data-testid={`portal-desktop-os-${tab.id}`}
                              role="tab"
                              aria-selected={desktopOs === tab.id}
                              onClick={() => setDesktopOs(tab.id)}
                              className={`rounded-md px-2.5 py-1 text-caption font-medium whitespace-nowrap transition-colors ${
                                desktopOs === tab.id
                                  ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                                  : 'text-mid hover:text-ink'
                              }`}
                            >
                              {tab.label}
                            </button>
                          ))}
                        </div>
                        <a
                          href={checksumsUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-mono-tabular text-caption text-plot hover:underline"
                        >
                          checksums.txt
                        </a>
                      </div>

                      {desktopOs === 'jetbrains' ? (
                        <div className="space-y-2.5">
                          <h3 className="text-body font-semibold text-ink">{tp.jetbrainsTitle}</h3>
                          <p className="text-small text-mid">{tp.jetbrainsDesc}</p>
                          <div className="flex flex-wrap items-center gap-2">
                            <pre
                              data-testid="portal-jetbrains-snippet"
                              className="overflow-x-auto rounded-lg border border-line bg-paper px-3 py-2 text-small text-ink"
                            >
                              {jetBrainsEnvCommand}
                            </pre>
                            <button
                              type="button"
                              id="btn-copy-jetbrains-env"
                              data-testid="btn-copy-jetbrains-env"
                              onClick={() => copyText('jb', jetBrainsEnvCommand)}
                              className="ledger-btn-secondary"
                            >
                              {copiedId === 'jb' ? copy.common.copied : tp.btnCopyEnvCmd}
                            </button>
                          </div>
                          <p className="text-caption text-muted">{tp.jetbrainsHint}</p>
                        </div>
                      ) : (
                        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                          <div className="space-y-3">
                            <h3 className="text-body font-semibold text-ink">
                              {tp.step1InstallHelper}
                            </h3>
                            {hasNativeDesktopInstaller ? (
                              <>
                                <p className="text-small text-mid">{tp.desktopInstallerDesc}</p>
                                <div className="flex flex-wrap gap-2">
                                  {desktopInstallersForOs.map((art) => (
                                    <a
                                      key={art.id}
                                      href={art.downloadUrl}
                                      download={art.filename}
                                      data-testid={`btn-download-pkg-${art.id}`}
                                      className="ledger-btn-secondary"
                                    >
                                      <Download className="size-3.5" aria-hidden="true" />
                                      {formatDesktopArtifactLabel(art)}
                                      {art.sizeBytes ? ` (${formatArtifactBytes(art.sizeBytes)})` : ''}
                                    </a>
                                  ))}
                                </div>
                              </>
                            ) : desktopBinariesForOs.length > 0 ? (
                              <>
                                <p className="text-small text-mid">{tp.desktopBinaryOnlyDesc}</p>
                                <div className="flex flex-wrap gap-2">
                                  {desktopBinariesForOs.map((bin) => (
                                    <a
                                      key={bin.id}
                                      href={bin.downloadUrl}
                                      download={bin.filename}
                                      data-testid={`btn-download-bin-${bin.id}`}
                                      className="ledger-btn-secondary"
                                    >
                                      <Download className="size-3.5" aria-hidden="true" />
                                      {formatDesktopArtifactLabel(bin)}
                                    </a>
                                  ))}
                                </div>
                                <div
                                  data-testid="portal-binary-2line-instructions"
                                  className="rounded-lg border border-line bg-paper p-3"
                                >
                                  <div className="mb-1.5 flex items-center justify-between gap-2">
                                    <span className="text-caption font-semibold text-ink">
                                      {tp.desktopQuickStepsTitle}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => copyText('bin2', binaryTwoLineSetup)}
                                      className="text-caption font-medium text-plot hover:underline"
                                    >
                                      {copiedId === 'bin2' ? copy.common.copied : copy.common.copy}
                                    </button>
                                  </div>
                                  <pre className="overflow-x-auto text-caption leading-relaxed text-ink">
                                    {binaryTwoLineSetup}
                                  </pre>
                                </div>
                              </>
                            ) : (
                              <p className="text-small text-muted">{tp.desktopNoArtifacts}</p>
                            )}
                          </div>

                          <div className="space-y-3">
                            <h3 className="text-body font-semibold text-ink">
                              {tp.desktopConnectStep2Title}
                            </h3>
                            <p className="text-small text-mid">
                              {hasNativeDesktopInstaller
                                ? tp.desktopOneClickDesc
                                : tp.desktopBinaryConnectDesc}
                            </p>
                            <div>
                              <button
                                type="button"
                                id="btn-connect-desktop-1click"
                                data-testid="btn-connect-desktop-1click"
                                disabled={
                                  bootstrappingTarget !== null || user.userStatus !== 'active'
                                }
                                onClick={() =>
                                  void handleOneClickConnect('desktop', hasNativeDesktopInstaller)
                                }
                                className="ledger-btn-secondary"
                              >
                                {bootstrappingTarget === 'desktop'
                                  ? tp.btnMintingLink
                                  : hasNativeDesktopInstaller
                                    ? tp.btnConnectDesktop
                                    : tp.btnGenerateCliLogin}
                              </button>
                            </div>

                            {selfBootstrap && selfBootstrap.target === 'desktop' ? (
                              <div
                                data-testid="portal-bootstrap-fallback-desktop"
                                className="space-y-2 rounded-lg border border-line bg-paper p-3 text-caption"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="font-semibold text-ink">
                                    {hasNativeDesktopInstaller
                                      ? tp.fallbackHeading
                                      : tp.desktopQuickStepsTitle}
                                  </span>
                                  <span className="font-mono-tabular text-muted">
                                    {copy.common.expires}{' '}
                                    {formatExpiry(selfBootstrap.data.expiresAt, locale)}
                                  </span>
                                </div>
                                <p className="text-mid">{tp.desktopFallbackDesc}</p>
                                <pre
                                  data-testid="portal-desktop-fallback-cli"
                                  className="overflow-x-auto rounded border border-line bg-card px-2.5 py-2 text-caption text-ink"
                                >
                                  {desktopFallbackCliCmd}
                                </pre>
                                <div className="flex flex-wrap items-center gap-3">
                                  <button
                                    type="button"
                                    data-testid="btn-copy-desktop-cli"
                                    onClick={() => copyText('desk-cli', desktopFallbackCliCmd)}
                                    className="ledger-btn-secondary px-2.5 py-1 text-caption"
                                  >
                                    {copiedId === 'desk-cli'
                                      ? copy.common.copied
                                      : tp.btnCopyCliCommand}
                                  </button>
                                  {hasNativeDesktopInstaller ? (
                                    <a
                                      href={selfBootstrap.data.deepLinks.desktopApp}
                                      className="font-medium text-plot hover:underline"
                                    >
                                      {tp.btnLaunchDesktopAgain}
                                    </a>
                                  ) : null}
                                </div>
                              </div>
                            ) : null}
                          </div>
                        </div>
                      )}
                    </div>
                  ) : null}

                  {/* Channel 3: Browser Cloud Workspace */}
                  {activeChannel === 'browser_workspace' && hostedCloudIdeUrl ? (
                    <div
                      data-testid="portal-channel-panel-browser_workspace"
                      className="flex flex-wrap items-center justify-between gap-4 border-b border-line pb-5"
                    >
                      <div className="max-w-[60ch] space-y-1">
                        <h3 className="text-body font-semibold text-ink">
                          {tp.browserWorkspaceTitle}
                        </h3>
                        <p className="text-small text-mid">{tp.browserWorkspaceDesc}</p>
                        <p className="font-mono-tabular text-caption text-muted">
                          {tp.browserWorkspaceEndpoint} {hostedCloudIdeUrl}
                        </p>
                      </div>
                      <a
                        href={hostedCloudIdeUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        id="btn-launch-browser-workspace"
                        data-testid="btn-launch-browser-workspace"
                        className="ledger-btn-secondary"
                      >
                        <ExternalLink className="size-3.5" aria-hidden="true" />
                        {tp.btnLaunchBrowserWorkspace}
                      </a>
                    </div>
                  ) : null}

                  {/* Channel 4: Shell Script (when explicitly enabled) */}
                  {activeChannel === 'pipe_to_shell' && channelFlags.pipeToShell ? (
                    <div
                      data-testid="portal-channel-panel-pipe_to_shell"
                      className="space-y-3 border-b border-line pb-5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-small text-mid">
                          <strong className="font-medium text-status-alert">
                            {tp.shellDevOnlyTag}:
                          </strong>{' '}
                          {tp.shellDevOnlyNote}
                        </p>
                        <div
                          role="tablist"
                          aria-label="Shell platform"
                          className="inline-flex rounded-lg border border-line bg-well p-0.5"
                        >
                          {(
                            [
                              { id: 'unix' as ShellScriptOsTab, label: 'macOS / Linux' },
                              { id: 'windows' as ShellScriptOsTab, label: 'PowerShell' },
                            ] as const
                          ).map((tab) => (
                            <button
                              key={tab.id}
                              type="button"
                              role="tab"
                              aria-selected={shellOs === tab.id}
                              onClick={() => setShellOs(tab.id)}
                              className={`rounded-md px-2.5 py-1 text-caption font-medium transition-colors ${
                                shellOs === tab.id
                                  ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                                  : 'text-mid hover:text-ink'
                              }`}
                            >
                              {tab.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                        <div className="space-y-1.5 rounded-lg border border-line bg-paper p-3">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-caption font-semibold text-ink">
                              {tp.shellInstallLabel}
                            </span>
                            <button
                              type="button"
                              id="btn-copy-connect-cmd"
                              data-testid="btn-copy-connect-cmd"
                              onClick={() => copyText('sh-install', shellInstallCmd)}
                              className="text-caption font-medium text-plot hover:underline"
                            >
                              {copiedId === 'sh-install' ? copy.common.copied : copy.common.copy}
                            </button>
                          </div>
                          <pre
                            data-testid="portal-connect-command"
                            className="overflow-x-auto text-caption text-ink"
                          >
                            {shellInstallCmd}
                          </pre>
                        </div>

                        <div className="space-y-1.5 rounded-lg border border-line bg-paper p-3">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-caption font-semibold text-ink">
                              {tp.revertToggleTitle}
                            </span>
                            <button
                              type="button"
                              onClick={() => copyText('sh-uninst', shellUninstallCmd)}
                              className="text-caption font-medium text-plot hover:underline"
                            >
                              {copiedId === 'sh-uninst' ? copy.common.copied : copy.common.copy}
                            </button>
                          </div>
                          <pre className="overflow-x-auto text-caption text-ink">
                            {shellUninstallCmd}
                          </pre>
                        </div>
                      </div>
                    </div>
                  ) : null}
                </div>
              )}

              {/* Collapsed disclosures: Editor/terminal monitoring + Revert instructions */}
              <div className="divide-y divide-line border-b border-line">
                {/* IDE & terminal monitoring disclosure */}
                <div data-testid="portal-usage-monitor-discovery">
                  <button
                    type="button"
                    aria-expanded={monitorOpen}
                    onClick={() => setMonitorOpen((v) => !v)}
                    className="flex w-full items-center justify-between gap-3 py-3 text-left text-small font-medium text-ink transition-colors hover:text-plot"
                  >
                    <span>
                      {tp.monitorUsageTitle}{' '}
                      <span className="font-normal text-muted">— {tp.monitorUsageHint}</span>
                    </span>
                    {monitorOpen ? (
                      <ChevronDown className="size-4 shrink-0 text-muted" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden="true" />
                    )}
                  </button>
                  {monitorOpen ? (
                    <div className="grid grid-cols-1 gap-4 pb-4 lg:grid-cols-2">
                      <div className="space-y-1.5 text-small text-mid">
                        <p className="font-semibold text-ink">{tp.monitorIdeTitle}</p>
                        <p>{tp.monitorIdeBody}</p>
                      </div>
                      <div className="space-y-2">
                        <p className="text-small font-semibold text-ink">{tp.monitorCliTitle}</p>
                        {monitorCommands.map((item) => (
                          <div
                            key={item.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-paper px-3 py-2 text-caption"
                          >
                            <div className="min-w-0">
                              <span className="block text-muted">{item.label}</span>
                              <code
                                data-testid={`portal-usage-cmd-${item.id}`}
                                className="font-medium text-ink"
                              >
                                {item.cmd}
                              </code>
                            </div>
                            <button
                              type="button"
                              data-testid={`btn-copy-usage-cmd-${item.id}`}
                              onClick={() => copyText(`mon-${item.id}`, item.cmd)}
                              className="inline-flex items-center gap-1 font-medium text-plot hover:underline"
                            >
                              {copiedId === `mon-${item.id}` ? (
                                <Check className="size-3 text-positive" aria-hidden="true" />
                              ) : (
                                <Copy className="size-3" aria-hidden="true" />
                              )}
                              {copiedId === `mon-${item.id}`
                                ? copy.common.copied
                                : copy.common.copy}
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>

                {/* Revert & restore disclosure */}
                <div>
                  <button
                    type="button"
                    id="portal-revert-toggle"
                    data-testid="portal-revert-toggle"
                    aria-expanded={revertOpen}
                    onClick={() => setRevertOpen((v) => !v)}
                    className="flex w-full items-center justify-between gap-3 py-3 text-left text-small font-medium text-ink transition-colors hover:text-plot"
                  >
                    <span>
                      {tp.revertToggleTitle}{' '}
                      <span className="font-normal text-muted">— {tp.revertToggleHint}</span>
                    </span>
                    {revertOpen ? (
                      <ChevronDown className="size-4 shrink-0 text-muted" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden="true" />
                    )}
                  </button>
                  {revertOpen ? (
                    <div
                      data-testid="portal-revert-panel"
                      className="space-y-3 pb-4 text-small text-mid"
                    >
                      <p>{tp.revertBody}</p>
                      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                        <div className="rounded-lg border border-line bg-paper p-3">
                          <p className="font-semibold text-ink">{tp.revertIdeTitle}</p>
                          <p className="mt-1 text-caption">{tp.revertIdeDesc}</p>
                        </div>
                        <div className="rounded-lg border border-line bg-paper p-3">
                          <div className="flex items-center justify-between gap-2">
                            <p className="font-semibold text-ink">{tp.revertDesktopTitle}</p>
                            <button
                              type="button"
                              onClick={() => copyText('rev-cli', revertCliCmd)}
                              className="text-caption font-medium text-plot hover:underline"
                            >
                              {copiedId === 'rev-cli' ? copy.common.copied : copy.common.copy}
                            </button>
                          </div>
                          <p className="mt-1 text-caption">{tp.revertDesktopDesc}</p>
                          <code className="mt-1 block text-caption text-ink">{revertCliCmd}</code>
                        </div>
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          )}
        </Section>
      ) : null}

      {/* Legacy static keys & local helper — strictly inside collapsed disclosure and ONLY when allowed */}
      {showLegacyKeys ? (
        <div
          data-testid="portal-advanced-legacy-access"
          className="border-y border-line"
        >
          <button
            type="button"
            id="portal-advanced-legacy-toggle"
            data-testid="portal-advanced-legacy-toggle"
            aria-expanded={legacyOpen}
            onClick={() => setLegacyOpen((v) => !v)}
            className="flex w-full items-center justify-between gap-3 py-3.5 text-left transition-colors hover:bg-surface-hover"
          >
            <div>
              <span className="block text-body font-medium text-ink">{tp.advancedLegacyTitle}</span>
              <span className="block text-small text-muted">{tp.advancedLegacySubtitle}</span>
            </div>
            {legacyOpen ? (
              <ChevronDown className="size-4 shrink-0 text-muted" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden="true" />
            )}
          </button>

          {legacyOpen ? (
            <div className="space-y-6 border-t border-line py-5">
              {/* Temporary personal API keys */}
              <div className="space-y-4" data-testid="portal-phase1">
                <div>
                  <h3 className="text-body font-semibold text-ink">{tp.legacyKeySectionTitle}</h3>
                  <p className="mt-0.5 text-small text-mid">{tp.legacyKeySectionHint}</p>
                </div>

                <form
                  onSubmit={handleGenerateKey}
                  className="grid grid-cols-1 items-end gap-3 sm:grid-cols-12"
                >
                  <div className="sm:col-span-6">
                    <label htmlFor="portal-key-alias" className="ledger-label">
                      {tp.legacyKeyAliasLabel}
                    </label>
                    <input
                      id="portal-key-alias"
                      data-testid="portal-key-alias"
                      type="text"
                      required
                      value={keyAlias}
                      onChange={(e) => setKeyAlias(e.target.value)}
                      className="ledger-input font-mono-tabular"
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <label htmlFor="portal-key-ttl" className="ledger-label">
                      {tp.legacyKeyExpiryLabel}
                    </label>
                    <select
                      id="portal-key-ttl"
                      value={durationDays}
                      onChange={(e) => setDurationDays(e.target.value)}
                      className="ledger-input font-mono-tabular"
                    >
                      {['7', '14', '30', '60', '90'].map((d) => (
                        <option key={d} value={d}>
                          {d} {tp.legacyKeyDaysOption}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="sm:col-span-3">
                    <button
                      type="submit"
                      id="btn-generate-personal-key"
                      data-testid="btn-generate-personal-key"
                      disabled={issuingKey || user.userStatus !== 'active'}
                      className="ledger-btn-secondary w-full"
                    >
                      {issuingKey ? tp.legacyKeyGeneratingBtn : tp.legacyKeyGenerateBtn}
                    </button>
                  </div>
                </form>

                {issuedResult ? (
                  <div
                    data-testid="portal-issued-key-box"
                    className="space-y-2 rounded-lg border border-status-healthy-border bg-positive-soft p-3.5 text-small"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-positive">{tp.legacyKeyIssuedHeading}</span>
                      <span className="font-mono-tabular text-caption text-mid">
                        {copy.common.expires} {formatExpiry(issuedResult.expiresAt, locale)}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <code className="min-w-0 flex-1 truncate rounded border border-line bg-card px-2.5 py-1.5 text-small text-ink">
                        {issuedResult.apiKey}
                      </code>
                      <button
                        type="button"
                        id="btn-copy-issued-key"
                        onClick={() => copyText('issued-key', issuedResult.apiKey)}
                        className="ledger-btn-secondary shrink-0"
                      >
                        {copiedId === 'issued-key' ? copy.common.copied : copy.common.copy}
                      </button>
                    </div>
                  </div>
                ) : null}

                <div className="space-y-2.5 rounded-lg border border-line bg-paper p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div
                      role="tablist"
                      aria-label="Manual setup platform"
                      className="inline-flex rounded-lg border border-line bg-well p-0.5"
                    >
                      {(['unix', 'windows', 'jetbrains'] as SetupOsTab[]).map((tab) => (
                        <button
                          key={tab}
                          type="button"
                          id={`portal-setup-${tab}`}
                          role="tab"
                          aria-selected={setupOs === tab}
                          onClick={() => setSetupOs(tab)}
                          className={`rounded-md px-2.5 py-1 text-caption font-medium transition-colors ${
                            setupOs === tab
                              ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                              : 'text-mid hover:text-ink'
                          }`}
                        >
                          {legacyCommands[tab].label}
                        </button>
                      ))}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        id="btn-download-user-config-json"
                        data-testid="btn-download-user-config-json"
                        onClick={handleDownloadUserConfigJson}
                        className="ledger-btn-secondary px-2.5 py-1 text-caption"
                      >
                        {tp.legacyDownloadConfigBtn}
                      </button>
                      <button
                        type="button"
                        id="btn-download-mdm-json"
                        data-testid="btn-download-mdm-json"
                        disabled={downloadingMdm === 'phase1'}
                        onClick={() => void handleDownloadMdm('phase1')}
                        className="ledger-btn-secondary px-2.5 py-1 text-caption"
                      >
                        {downloadingMdm === 'phase1'
                          ? tp.legacyDownloadingBtn
                          : tp.legacyDownloadMdmBtn}
                      </button>
                      <button
                        type="button"
                        id="btn-copy-setup-cmd"
                        onClick={() => copyText('legacy-cmd', legacyCommands[setupOs].code)}
                        className="ledger-btn-secondary px-2.5 py-1 text-caption"
                      >
                        {copiedId === 'legacy-cmd' ? copy.common.copied : tp.legacyCopyCommandBtn}
                      </button>
                    </div>
                  </div>
                  <pre className="overflow-x-auto text-caption leading-relaxed text-ink">
                    {legacyCommands[setupOs].code}
                  </pre>
                </div>

                {/* Issued keys list */}
                <div className="space-y-2">
                  <p className="text-small font-semibold text-ink">
                    {tp.legacyIssuedListTitle} ({userKeys.length})
                  </p>
                  {userKeys.length === 0 ? (
                    <p className="text-small text-muted">{tp.legacyIssuedEmpty}</p>
                  ) : (
                    <div className="divide-y divide-line border-y border-line text-small">
                      {userKeys.slice(0, 5).map((k) => (
                        <div
                          key={k.keyId}
                          className="flex flex-wrap items-center justify-between gap-2 py-2.5"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <code className="font-semibold text-ink">{k.keyPrefix}…</code>
                            <span className="text-mid">{k.keyAlias}</span>
                            <StatusTag
                              label={
                                k.authPhase === 'phase2_broker'
                                  ? tp.legacyKeyTypeShort
                                  : tp.legacyKeyTypeStatic
                              }
                              tone={k.authPhase === 'phase2_broker' ? 'cobalt' : 'neutral'}
                            />
                          </div>
                          <div className="flex items-center gap-3 font-mono-tabular text-caption text-muted">
                            {k.revokedAt ? (
                              <StatusTag label={copy.common.revoked} tone="blocked" />
                            ) : (
                              <>
                                <span>
                                  {copy.common.expires} {formatExpiry(k.expiresAt, locale)}
                                </span>
                                <button
                                  type="button"
                                  id={`portal-revoke-key-${k.keyId}`}
                                  onClick={() => void handleRevokeKey(k.keyId)}
                                  className="font-medium text-status-blocked hover:underline"
                                >
                                  {tp.legacyRevokeBtn}
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Legacy Python local helper */}
              <div className="space-y-3 border-t border-line pt-5" data-testid="portal-phase2">
                <div>
                  <h3 className="text-body font-semibold text-ink">{tp.legacyPythonTitle}</h3>
                  <p className="mt-0.5 text-small text-mid">{tp.legacyPythonHint}</p>
                </div>

                {isDemoSeed ? (
                  <div className="space-y-3">
                    <button
                      type="button"
                      id="btn-test-phase2-broker"
                      data-testid="btn-test-phase2-broker"
                      disabled={exchanging || user.userStatus !== 'active'}
                      onClick={() => void handleTestExchange()}
                      className="ledger-btn-secondary"
                    >
                      <RefreshCw
                        className={`size-3.5 ${exchanging ? 'animate-spin' : ''}`}
                        aria-hidden="true"
                      />
                      {exchanging ? tp.legacyPythonTestingBtn : tp.legacyPythonTestBtn}
                    </button>

                    {brokerResult ? (
                      <div
                        data-testid="portal-broker-result"
                        className="space-y-2 rounded-lg border border-accent-border bg-accent-subtle p-3 text-small"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-plot">
                            {tp.legacyPythonActiveHeading}
                          </span>
                          <span className="font-mono-tabular text-caption text-mid">
                            {Math.round(brokerResult.ttlSeconds / 60)}m
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <code className="min-w-0 flex-1 truncate rounded border border-line bg-card px-2.5 py-1 text-small text-ink">
                            {brokerResult.ephemeralKey}
                          </code>
                          <button
                            type="button"
                            id="btn-copy-broker-key"
                            onClick={() => copyText('broker-key', brokerResult.ephemeralKey)}
                            className="ledger-btn-secondary shrink-0"
                          >
                            {copiedId === 'broker-key' ? copy.common.copied : copy.common.copy}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-paper p-3 text-small">
                    <span className="text-mid">{tp.legacyPythonMdmNote}</span>
                    <button
                      type="button"
                      id="btn-download-phase2-mdm"
                      disabled={downloadingMdm === 'phase2'}
                      onClick={() => void handleDownloadMdm('phase2')}
                      className="ledger-btn-secondary px-2.5 py-1 text-caption"
                    >
                      {downloadingMdm === 'phase2'
                        ? tp.legacyDownloadingBtn
                        : tp.legacyPythonDownloadMdmBtn}
                    </button>
                  </div>
                )}

                <div className="rounded-lg border border-line bg-paper p-3">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-caption font-semibold text-mid">
                      {tp.legacyPythonRunLabel}
                    </span>
                    <button
                      type="button"
                      id="btn-copy-phase2-helper"
                      onClick={() => copyText('py-helper', pythonHelperCommand)}
                      className="text-caption font-medium text-plot hover:underline"
                    >
                      {copiedId === 'py-helper' ? copy.common.copied : copy.common.copy}
                    </button>
                  </div>
                  <pre className="overflow-x-auto text-caption leading-relaxed text-ink">
                    {pythonHelperCommand}
                  </pre>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
