import type { Channel } from './types.ts';

export function createChannels(channels: Record<string, Channel> = {}) {
  return {
    registerChannel(name: string, channel: Channel): void {
      channels[name] = channel;
    },
    getChannel(name: string): Channel {
      const channel = channels[name];
      if (!channel) throw new Error(`Unknown channel: ${name}`);
      return channel;
    },
  };
}
