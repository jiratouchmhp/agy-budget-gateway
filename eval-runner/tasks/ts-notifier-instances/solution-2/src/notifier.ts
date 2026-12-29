import { createNotifier } from './instance.ts';
import type { Channel, Message, Notifier, Outcome, Settings, Stats } from './types.ts';

// The notifier behind the package-level functions. Made on first use, because some services set
// NOTIFY_SENDER after importing us.
let shared: Notifier | undefined;

function current(): Notifier {
  shared ??= createNotifier();
  return shared;
}

/** Changes only the settings that are given. */
export function configure(patch: Partial<Settings>): void {
  current().configure(patch);
}

export function registerChannel(name: string, channel: Channel): void {
  current().registerChannel(name, channel);
}

/** Adds a template or replaces one, including the built-in ones. */
export function registerTemplate(name: string, source: string): void {
  current().registerTemplate(name, source);
}

export async function notify(message: Message): Promise<Outcome> {
  return current().notify(message);
}

export function stats(): Stats {
  return current().stats();
}

/** The next call of a package-level function starts with a fresh notifier. */
export function resetForTests(): void {
  shared = undefined;
}
