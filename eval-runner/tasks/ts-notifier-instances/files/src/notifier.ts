import { clearChannels, getChannel } from './channels.ts';
import { clearDedupe, deliveryInProgress, track, wasSent } from './dedupe.ts';
import { clearSettings, getSettings } from './settings.ts';
import { clearTemplates, render } from './templates.ts';
import type { Message, Outcome, Stats } from './types.ts';

let counters: Stats = { sent: 0, duplicates: 0, failed: 0 };

export async function notify(message: Message): Promise<Outcome> {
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

  const delivery = channel({ from: getSettings().sender, to: message.to, body });
  try {
    await (key ? track(key, delivery) : delivery);
  } catch (error) {
    counters.failed += 1;
    throw error;
  }
  counters.sent += 1;
  return 'sent';
}

/** A copy, so callers cannot change the counters. */
export function stats(): Stats {
  return { ...counters };
}

export function resetForTests(): void {
  counters = { sent: 0, duplicates: 0, failed: 0 };
  clearSettings();
  clearChannels();
  clearTemplates();
  clearDedupe();
}
