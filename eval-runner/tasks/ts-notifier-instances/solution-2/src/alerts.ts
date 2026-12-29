import { notify as defaultNotify } from './notifier.ts';
import type { Notify, Outcome } from './types.ts';

const RECIPIENT = 'oncall@example.com';

/** Pages the person on call. Repeats of the same text are dropped. */
export async function raiseAlert(
  level: 'warn' | 'page',
  text: string,
  notify: Notify = defaultNotify,
): Promise<Outcome> {
  return notify({
    channel: level === 'page' ? 'pager' : 'email',
    to: RECIPIENT,
    template: 'alert',
    data: { level, text },
    dedupeKey: `alert:${text}`,
  });
}
