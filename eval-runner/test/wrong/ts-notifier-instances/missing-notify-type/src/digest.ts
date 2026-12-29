import { notify as defaultNotify } from './default.ts';
import type { Message, Outcome } from './types.ts';

export interface Reader {
  email: string;
  name: string;
  count: number;
}

/** Sends one digest a day to each reader that has news. */
export async function sendDigest(
  readers: Reader[],
  day: string,
  notify: (message: Message) => Promise<Outcome> = defaultNotify,
): Promise<Outcome[]> {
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
