import type { Channel } from './types.ts';

export function createChannels(given: Record<string, Channel> = {}) {
  const channels = new Map<string, Channel>(Object.entries(given));
  return {
    registerChannel(name: string, channel: Channel): void {
      channels.set(name, channel);
    },
    getChannel(name: string): Channel {
      const channel = channels.get(name);
      if (!channel) throw new Error(`Unknown channel: ${name}`);
      return channel;
    },
  };
}
