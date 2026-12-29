import { createNotifier } from './notifier.ts';
import type { Channel, Message, Notifier, Outcome, Settings, Stats } from './types.ts';

let current: Notifier | null = null;

// Created on first use: services may set NOTIFY_SENDER after importing the package.
const shared = (): Notifier => (current ??= createNotifier());

export const configure = (patch: Partial<Settings>): void => shared().configure(patch);
export const registerChannel = (name: string, channel: Channel): void => shared().registerChannel(name, channel);
export const registerTemplate = (name: string, source: string): void => shared().registerTemplate(name, source);
export const notify = async (message: Message): Promise<Outcome> => shared().notify(message);
export const stats = (): Stats => shared().stats();

export function resetForTests(): void {
  current = null;
}
