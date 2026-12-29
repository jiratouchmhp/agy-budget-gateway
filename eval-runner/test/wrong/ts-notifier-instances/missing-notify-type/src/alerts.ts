import { notify as defaultNotify } from './default.ts';
import type { Message, Outcome } from './types.ts';

const RECIPIENT = 'oncall@example.com';

/** Pages the person on call. Repeats of the same text are dropped. */
export async function raiseAlert(
  level: 'warn' | 'page',
  text: string,
  notify: (message: Message) => Promise<Outcome> = defaultNotify,
): Promise<Outcome> {
  return notify({
    channel: level === 'page' ? 'pager' : 'email',
    to: RECIPIENT,
    template: 'alert',
    data: { level, text },
    dedupeKey: `alert:${text}`,
  });
}
