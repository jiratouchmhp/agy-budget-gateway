import { notify as defaultNotify } from './notifier.ts';
import type { Notify, Outcome } from './types.ts';

export interface Reader {
  email: string;
  name: string;
  count: number;
}

/** Sends one digest a day to each reader that has news. */
export async function sendDigest(readers: Reader[], day: string, notify: Notify = defaultNotify): Promise<Outcome[]> {
  const withNews = readers.filter((r) => r.count > 0);
  return Promise.all(
    withNews.map((r) =>
      notify({
        channel: 'email',
        to: r.email,
        template: 'digest',
        data: { name: r.name, count: r.count },
        dedupeKey: `digest:${day}:${r.email}`,
      }),
    ),
  );
}
