import type { OpsSettings, PrimaryDistributionChannel } from '@agy/shared';
import { Globe, MonitorDown, Puzzle, SquareTerminal, type LucideIcon } from 'lucide-react';

export interface Channel {
  id: PrimaryDistributionChannel;
  name: string;
  icon: LucideIcon;
  setting: 'distIdeExtensionEnabled' | 'distDesktopInstallerEnabled' | 'distBrowserWorkspaceEnabled' | 'allowPipeToShellInstallers';
}

/** The ways to install that people see in My usage, in the order they take over from each other. */
export const CHANNELS: readonly Channel[] = [
  { id: 'ide_extension', name: 'IDE extension', icon: Puzzle, setting: 'distIdeExtensionEnabled' },
  { id: 'desktop_installer', name: 'Desktop installer', icon: MonitorDown, setting: 'distDesktopInstallerEnabled' },
  { id: 'browser_workspace', name: 'Browser workspace', icon: Globe, setting: 'distBrowserWorkspaceEnabled' },
  { id: 'pipe_to_shell', name: 'Command line', icon: SquareTerminal, setting: 'allowPipeToShellInstallers' },
];

export const DEFAULT_PUBLISHER = 'antigravity-gateway.agy-connect';

export const channelById = (id: PrimaryDistributionChannel) => CHANNELS.find((c) => c.id === id) ?? CHANNELS[0];

export function isChannelOn(settings: OpsSettings, id: PrimaryDistributionChannel): boolean {
  const { setting } = channelById(id);
  const usual = setting === 'distIdeExtensionEnabled' || setting === 'distDesktopInstallerEnabled';
  return settings[setting] ?? usual;
}

export const firstChannel = (settings: OpsSettings) => settings.primaryDistributionChannel ?? 'ide_extension';

/** Which one opens first once `off` is turned off. */
export function firstWithout(settings: OpsSettings, off: PrimaryDistributionChannel): PrimaryDistributionChannel {
  if (firstChannel(settings) !== off) return firstChannel(settings);
  return CHANNELS.find((c) => c.id !== off && isChannelOn(settings, c.id))?.id ?? 'ide_extension';
}
