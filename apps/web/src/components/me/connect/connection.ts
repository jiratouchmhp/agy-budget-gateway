import type {
  EnrolledDevice,
  EnrollmentDeepLinks,
  PrimaryDistributionChannel,
  SetupManifestArtifact,
  SetupManifestResponse,
} from '@agy/shared';
import type { PortalMeResponse } from '../../../api/client';
import type { useSession } from '../../../session';

export type IdeEditorChoice = 'antigravity' | 'vscode' | 'vscode-insiders';

export const EDITOR_STORAGE_KEY = 'agy.connect.editor';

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
  extensionVersion?: string | null;
  extensionBuildHash?: string | null;
  minClientVersion?: string | null;
  vsixSha256?: string | null;
  autoUpdateSupported?: boolean;
  artifacts: SetupManifestArtifact[];
  /** The recommended way comes first. */
  channels: PrimaryDistributionChannel[];
  primaryChannel: PrimaryDistributionChannel;
  /** Whether the optional always-on `agy-connect` terminal agent is enabled. */
  terminalAgentEnabled?: boolean;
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
      manifest?.channels.desktopInstaller ?? me.distDesktopInstallerEnabled ?? capabilities.distDesktopInstallerEnabled ?? false,
    browser_workspace:
      Boolean(cloudIdeUrl) &&
      (manifest?.channels.browserWorkspace ??
        me.distBrowserWorkspaceEnabled ??
        capabilities.distBrowserWorkspaceEnabled ??
        false),
    pipe_to_shell:
      manifest?.channels.pipeToShell ?? me.allowPipeToShellInstallers ?? capabilities.allowPipeToShellInstallers ?? false,
  };
  const terminalAgentEnabled =
    manifest?.channels.terminalAgent ??
    me.distTerminalAgentEnabled ??
    capabilities.distTerminalAgentEnabled ??
    false;
  const order: PrimaryDistributionChannel[] = ['ide_extension', 'desktop_installer', 'browser_workspace', 'pipe_to_shell'];
  const artifacts = manifest?.artifacts ?? [];
  const vsixArtifact = artifacts.find((a) => a.kind === 'vsix' || a.id === 'extension-vsix') ?? null;
  return {
    gatewayUrl: manifest?.gatewayUrl ?? me.gatewayPublicHost ?? 'https://gateway.example.com',
    controlPlaneUrl,
    brokerUrl:
      manifest?.brokerUrl ?? me.brokerPublicUrl ?? capabilities.brokerPublicUrl ?? `${trimSlash(controlPlaneUrl)}/api/v1/broker`,
    setupUrl,
    cloudIdeUrl,
    marketplaceUrl: (manifest?.extensionMarketplaceUrl ?? me.extensionMarketplaceUrl ?? capabilities.extensionMarketplaceUrl ?? '').trim(),
    checksumsUrl: manifest?.checksumsUrl ?? `${setupUrl}/checksums.txt`,
    extensionVersion: manifest?.extensionVersion ?? null,
    extensionBuildHash: manifest?.extensionBuildHash ?? null,
    minClientVersion: manifest?.minClientVersion ?? null,
    vsixSha256: manifest?.vsixSha256 ?? vsixArtifact?.sha256 ?? null,
    autoUpdateSupported: manifest?.autoUpdateSupported ?? Boolean(vsixArtifact?.available),
    artifacts,
    channels: order.filter((c) => on[c]).sort((a, b) => Number(b === primaryChannel) - Number(a === primaryChannel)),
    primaryChannel,
    terminalAgentEnabled,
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

const PLACEHOLDER_HOSTS = new Set(['example', 'example.com', 'example.org', 'example.net']);
const PLACEHOLDER_SUFFIXES = ['.example', '.example.com', '.example.org', '.example.net'];

/** Returns a real hostname for display (skipping `.example` / `.example.com` placeholders). */
export function hostnameOf(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.trim().toLowerCase();
    if (!host) return null;
    if (PLACEHOLDER_HOSTS.has(host) || PLACEHOLDER_SUFFIXES.some((s) => host.endsWith(s))) {
      return null;
    }
    return host;
  } catch {
    return null;
  }
}

/** Normalizes an `?editor=` query param or stored value to a known editor choice. */
export function normalizeEditorChoice(raw: string | null | undefined): IdeEditorChoice | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (v === 'antigravity' || v === 'antigravity-ide') return 'antigravity';
  if (v === 'vscode' || v === 'code') return 'vscode';
  if (v === 'vscode-insiders' || v === 'code-insiders' || v === 'insiders') return 'vscode-insiders';
  return null;
}

export function readStoredEditorChoice(): IdeEditorChoice {
  if (typeof window === 'undefined') return 'antigravity';
  try {
    return normalizeEditorChoice(window.localStorage?.getItem(EDITOR_STORAGE_KEY)) ?? 'antigravity';
  } catch {
    return 'antigravity';
  }
}

export function writeStoredEditorChoice(editor: IdeEditorChoice): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage?.setItem(EDITOR_STORAGE_KEY, editor);
  } catch {
    // Ignore restricted storage access
  }
}

/** Picks the exact URI scheme for the selected editor, falling back cleanly if a scheme was omitted. */
export function deepLinkForEditor(
  deepLinks: EnrollmentDeepLinks,
  editor: IdeEditorChoice = 'antigravity',
): string {
  if (editor === 'vscode') {
    return deepLinks.vscode || deepLinks.antigravityIde.replace(/^antigravity:\/\//i, 'vscode://');
  }
  if (editor === 'vscode-insiders') {
    return (
      deepLinks.vscodeInsiders ||
      deepLinks.antigravityIde.replace(/^antigravity:\/\//i, 'vscode-insiders://')
    );
  }
  return deepLinks.antigravityIde;
}

/** Returns the 1-line CLI command to install `agy-connect.vsix` into the selected editor. */
export function vsixCliCommand(editor: IdeEditorChoice): string {
  if (editor === 'vscode') return 'code --install-extension ~/Downloads/agy-connect.vsix';
  if (editor === 'vscode-insiders') return 'code-insiders --install-extension ~/Downloads/agy-connect.vsix';
  return 'antigravity --install-extension ~/Downloads/agy-connect.vsix';
}

/** Resolves the pre-configured host for a ready `.vsix` artifact, respecting explicit server metadata. */
export function resolveVsixPreconfiguredHost(
  vsix: (SetupManifestArtifact & { preconfiguredForHost?: string | null }) | null,
  connection: LaptopConnection,
): string | null {
  if (!vsix?.available) return null;
  if ('preconfiguredForHost' in vsix) {
    const raw = vsix.preconfiguredForHost?.trim();
    if (!raw) return null;
    return hostnameOf(raw.includes('://') ? raw : `https://${raw}`);
  }
  return hostnameOf(connection.controlPlaneUrl) ?? hostnameOf(connection.brokerUrl);
}

/** Returns the most recently active enrolled device, if any. */
export function latestActiveDevice(devices: readonly EnrolledDevice[] | undefined): EnrolledDevice | null {
  if (!devices || devices.length === 0) return null;
  const active = devices.filter((d) => d.status === 'active');
  if (active.length === 0) return null;
  return active.reduce((best, cur) => {
    const bestTs = Date.parse(best.lastSeenAt || best.createdAt || '') || 0;
    const curTs = Date.parse(cur.lastSeenAt || cur.createdAt || '') || 0;
    return curTs >= bestTs ? cur : best;
  });
}
