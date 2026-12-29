import { createChannels } from './channels.ts';
import { createDedupe } from './dedupe.ts';
import { createSettings } from './settings.ts';
import { createTemplates } from './templates.ts';
import type { Channel, Message, Notifier, NotifierOptions, Outcome, Settings, Stats } from './types.ts';

class NotifierInstance implements Notifier {
  private readonly settings: ReturnType<typeof createSettings>;
  private readonly channels: ReturnType<typeof createChannels>;
  private readonly templates = createTemplates();
  private readonly dedupe: ReturnType<typeof createDedupe>;
  private readonly counters: Stats = { sent: 0, duplicates: 0, failed: 0 };

  constructor(options: NotifierOptions) {
    this.settings = createSettings(options);
    this.channels = createChannels(options.channels);
    this.dedupe = createDedupe(this.settings.get);
  }

  configure(patch: Partial<Settings>): void {
    this.settings.configure(patch);
  }

  registerChannel(name: string, channel: Channel): void {
    this.channels.registerChannel(name, channel);
  }

  registerTemplate(name: string, source: string): void {
    this.templates.registerTemplate(name, source);
  }

  async notify(message: Message): Promise<Outcome> {
    const channel = this.channels.getChannel(message.channel);
    const body = this.templates.render(message.template, message.data);
    const key = message.dedupeKey && `${message.channel}:${message.dedupeKey}`;

    if (key) {
      if (this.dedupe.wasSent(key)) {
        this.counters.duplicates += 1;
        return 'duplicate';
      }
      const running = this.dedupe.deliveryInProgress(key);
      if (running) {
        await running;
        this.counters.duplicates += 1;
        return 'duplicate';
      }
    }

    const delivery = channel({ from: this.settings.get().sender, to: message.to, body });
    try {
      await (key ? this.dedupe.track(key, delivery) : delivery);
    } catch (error) {
      this.counters.failed += 1;
      throw error;
    }
    this.counters.sent += 1;
    return 'sent';
  }

  stats(): Stats {
    return { ...this.counters };
  }
}

export function createNotifier(options: NotifierOptions = {}): Notifier {
  return new NotifierInstance(options);
}
