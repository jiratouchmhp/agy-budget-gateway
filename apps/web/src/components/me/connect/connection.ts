import type { PrimaryDistributionChannel, SetupManifestArtifact, SetupManifestResponse } from '@agy/shared';
import type { PortalMeResponse } from '../../../api/client';
import type { useSession } from '../../../session';

type Capabilities = ReturnType<typeof useSession>['capabilities'];

/** The addresses and the ways to connect that this organization offers. */
export interface LaptopConnection {
  gatewayUrl: string;
  controlPlaneUrl: string;
  brokerUrl: string;
  setupUrl: string;
  cloudIdeUrl: string;
  marketplaceUrl: string;
  checksumsUrl: string;
  artifacts: SetupManifestArtifact[];
  /** The recommended way comes first. */
  channels: PrimaryDistributionChannel[];
  primaryChannel: PrimaryDistributionChannel;
}

const trimSlash = (url: string) => url.replace(/\/+$/, '');

export function readLaptopConnection(
  me: PortalMeResponse,
  manifest: SetupManifestResponse | null,
  capabilities: Capabilities,
): LaptopConnection {
  const controlPlaneUrl = manifest?.controlPlaneUrl ?? me.controlPlaneHost ?? window.location.origin;
  const setupUrl = trimSlash(me.setupBaseUrl ?? capabilities.setupBaseUrl ?? `${trimSlash(controlPlaneUrl)}/api/v1/setup`);
  const cloudIdeUrl = (manifest?.hostedCloudIdeUrl ?? me.hostedCloudIdeUrl ?? capabilities.hostedCloudIdeUrl ?? '').trim();
  const primaryChannel =
    manifest?.primaryDistributionChannel ??
    me.primaryDistributionChannel ??
    capabilities.primaryDistributionChannel ??
    'ide_extension';
  const on: Record<PrimaryDistributionChannel, boolean> = {
    ide_extension: manifest?.channels.ideExtension ?? me.distIdeExtensionEnabled ?? capabilities.distIdeExtensionEnabled ?? true,
    desktop_installer:
      manifest?.channels.desktopInstaller ?? me.distDesktopInstallerEnabled ?? capabilities.distDesktopInstallerEnabled ?? true,
    browser_workspace:
      Boolean(cloudIdeUrl) &&
      (manifest?.channels.browserWorkspace ??
        me.distBrowserWorkspaceEnabled ??
        capabilities.distBrowserWorkspaceEnabled ??
        false),
    pipe_to_shell:
      manifest?.channels.pipeToShell ?? me.allowPipeToShellInstallers ?? capabilities.allowPipeToShellInstallers ?? false,
  };
  const order: PrimaryDistributionChannel[] = ['ide_extension', 'desktop_installer', 'browser_workspace', 'pipe_to_shell'];
  return {
    gatewayUrl: manifest?.gatewayUrl ?? me.gatewayPublicHost ?? 'https://agy-gateway.corp.internal',
    controlPlaneUrl,
    brokerUrl:
      manifest?.brokerUrl ?? me.brokerPublicUrl ?? capabilities.brokerPublicUrl ?? `${trimSlash(controlPlaneUrl)}/api/v1/broker`,
    setupUrl,
    cloudIdeUrl,
    marketplaceUrl: (manifest?.extensionMarketplaceUrl ?? me.extensionMarketplaceUrl ?? capabilities.extensionMarketplaceUrl ?? '').trim(),
    checksumsUrl: manifest?.checksumsUrl ?? `${setupUrl}/checksums.txt`,
    artifacts: manifest?.artifacts ?? [],
    channels: order.filter((c) => on[c]).sort((a, b) => Number(b === primaryChannel) - Number(a === primaryChannel)),
    primaryChannel,
  };
}

export type ComputerOs = 'macos' | 'windows' | 'linux';

export function detectOs(): ComputerOs {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = (nav.userAgentData?.platform || nav.userAgent || '').toLowerCase();
  if (platform.includes('win')) return 'windows';
  if (platform.includes('mac') || platform.includes('darwin')) return 'macos';
  return 'linux';
}

export function osName(os: string): string {
  const lower = os.toLowerCase();
  if (lower === 'darwin' || lower === 'macos') return 'macOS';
  if (lower === 'windows') return 'Windows';
  if (lower === 'linux') return 'Linux';
  return os;
}

export function fileSize(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

const ARTIFACT_NAMES: Record<string, string> = {
  'macos-pkg': 'macOS Universal (.pkg)',
  'windows-msi': 'Windows x64 (.msi)',
  'windows-arm64-msi': 'Windows ARM64 (.msi)',
  'linux-deb': 'Debian / Ubuntu x64 (.deb)',
  'linux-arm64-deb': 'Debian / Ubuntu ARM64 (.deb)',
  'linux-rpm': 'RHEL / Fedora x64 (.rpm)',
  'linux-arm64-rpm': 'RHEL / Fedora ARM64 (.rpm)',
  'binary-darwin-arm64': 'macOS Apple Silicon (arm64)',
  'binary-darwin-amd64': 'macOS Intel (amd64)',
  'binary-windows-amd64': 'Windows x64 (.exe)',
  'binary-windows-arm64': 'Windows ARM64 (.exe)',
  'binary-linux-amd64': 'Linux x64 (amd64)',
  'binary-linux-arm64': 'Linux ARM64 (arm64)',
};

export const artifactName = (artifact: SetupManifestArtifact) => ARTIFACT_NAMES[artifact.id] ?? artifact.filename;

/** Opens a link such as `antigravity://` that belongs to a program on this computer. */
export function openProgramLink(url: string) {
  const link = document.createElement('a');
  link.href = url;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export function saveJson(name: string, value: unknown) {
  const url = URL.createObjectURL(new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}
