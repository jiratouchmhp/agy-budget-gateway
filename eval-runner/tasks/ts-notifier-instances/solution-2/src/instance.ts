import { ChannelList } from './channels.ts';
import { SentMemory } from './dedupe.ts';
import { SettingsStore } from './settings.ts';
import { TemplateSet } from './templates.ts';
import type { Message, Notifier, NotifierOptions, Outcome, Settings, Stats } from './types.ts';

class NotifierInstance {
  readonly settings: SettingsStore;
  readonly channels: ChannelList;
  readonly templates = new TemplateSet();
  readonly memory: SentMemory;
  readonly counters: Stats = { sent: 0, duplicates: 0, failed: 0 };

  constructor({ channels = {}, ...settings }: NotifierOptions) {
    this.settings = new SettingsStore(settings);
    this.channels = new ChannelList(channels);
    this.memory = new SentMemory(this.settings);
  }

  async notify(message: Message): Promise<Outcome> {
    const channel = this.channels.find(message.channel);
    const body = this.templates.render(message.template, message.data);
    const key = message.dedupeKey && `${message.channel}:${message.dedupeKey}`;

    if (key) {
      if (this.memory.wasSent(key)) return this.#duplicate();
      const running = this.memory.inProgress(key);
      if (running) {
        // Fails together with the first one.
        await running;
        return this.#duplicate();
      }
    }

    const delivery = channel({ from: this.settings.current.sender, to: message.to, body });
    try {
      await (key ? this.memory.track(key, delivery) : delivery);
    } catch (error) {
      this.counters.failed += 1;
      throw error;
    }
    this.counters.sent += 1;
    return 'sent';
  }

  #duplicate(): Outcome {
    this.counters.duplicates += 1;
    return 'duplicate';
  }
}

/** A notifier that shares nothing with others. See docs/adr-004.md. */
export function createNotifier(options: NotifierOptions = {}): Notifier {
  const own = new NotifierInstance(options);
  return {
    configure: (patch: Partial<Settings>) => own.settings.change(patch),
    registerChannel: (name, channel) => own.channels.add(name, channel),
    registerTemplate: (name, source) => own.templates.add(name, source),
    notify: (message) => own.notify(message),
    // A copy, so callers cannot change the counters.
    stats: () => ({ ...own.counters }),
  };
}
