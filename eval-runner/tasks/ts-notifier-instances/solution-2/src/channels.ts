import type { Channel } from './types.ts';

/** The channels of one notifier, by name. */
export class ChannelList {
  readonly #byName: Map<string, Channel>;

  constructor(given: Record<string, Channel>) {
    this.#byName = new Map(Object.entries(given));
  }

  add(name: string, channel: Channel): void {
    this.#byName.set(name, channel);
  }

  find(name: string): Channel {
    const channel = this.#byName.get(name);
    if (!channel) throw new Error(`Unknown channel: ${name}`);
    return channel;
  }
}
