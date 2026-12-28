import { createChannels } from './channels.ts';
import { createDedupe } from './dedupe.ts';
import { createSettings } from './settings.ts';
import { createTemplates } from './templates.ts';
import type { Message, Notifier, NotifierOptions, Outcome, Stats } from './types.ts';

export function createNotifier(options: NotifierOptions = {}): Notifier {
  const settings = createSettings(options);
  const { registerChannel, getChannel } = createChannels(options.channels);
  const { registerTemplate, render } = createTemplates();
  const { wasSent, deliveryInProgress, track } = createDedupe(settings.get);
  const counters: Stats = { sent: 0, duplicates: 0, failed: 0 };

  async function notify(message: Message): Promise<Outcome> {
    const channel = getChannel(message.channel);
    const body = render(message.template, message.data);
    const key = message.dedupeKey && `${message.channel}:${message.dedupeKey}`;

    if (key) {
      if (wasSent(key)) {
        counters.duplicates += 1;
        return 'duplicate';
      }
      const running = deliveryInProgress(key);
      if (running) {
        // Fails together with the first one.
        await running;
        counters.duplicates += 1;
        return 'duplicate';
      }
    }

    const delivery = channel({ from: settings.get().sender, to: message.to, body });
    try {
      await (key ? track(key, delivery) : delivery);
    } catch (error) {
      counters.failed += 1;
      throw error;
    }
    counters.sent += 1;
    return 'sent';
  }

  return {
    configure: settings.configure,
    registerChannel,
    registerTemplate,
    notify,
    /** A copy, so callers cannot change the counters. */
    stats: () => ({ ...counters }),
  };
}
