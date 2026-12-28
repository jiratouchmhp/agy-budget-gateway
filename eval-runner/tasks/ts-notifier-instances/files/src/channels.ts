import type { Channel } from './types.ts';

const channels = new Map<string, Channel>();

export function registerChannel(name: string, channel: Channel): void {
  channels.set(name, channel);
}

export function getChannel(name: string): Channel {
  const channel = channels.get(name);
  if (!channel) throw new Error(`Unknown channel: ${name}`);
  return channel;
}

export function clearChannels(): void {
  channels.clear();
}
