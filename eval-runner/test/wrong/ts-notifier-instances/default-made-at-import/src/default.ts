import { createNotifier } from './notifier.ts';

let current = createNotifier();

export const configure = (patch: any) => current.configure(patch);
export const registerChannel = (name: string, channel: any) => current.registerChannel(name, channel);
export const registerTemplate = (name: string, source: string) => current.registerTemplate(name, source);
export const notify = async (message: any) => current.notify(message);
export const stats = () => current.stats();
export function resetForTests(): void {
  current = createNotifier();
}
