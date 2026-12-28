import { notify } from './notifier.ts';
import type { Outcome } from './types.ts';

const RECIPIENT = 'oncall@example.com';

/** Pages the person on call. Repeats of the same text are dropped. */
export async function raiseAlert(level: 'warn' | 'page', text: string): Promise<Outcome> {
  return notify({
    channel: level === 'page' ? 'pager' : 'email',
    to: RECIPIENT,
    template: 'alert',
    data: { level, text },
    dedupeKey: `alert:${text}`,
  });
}
