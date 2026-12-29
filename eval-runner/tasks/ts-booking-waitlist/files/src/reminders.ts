import type { Store } from './store.ts';
import type { Message } from './types.ts';

const DAY = 24 * 3_600_000;

export interface ReminderOptions {
  store: Store;
  notify: (message: Message) => void;
  clock?: () => number;
}

/** Runs every evening. Reminds the members of all classes in the next 24 hours, returns how many. */
export function sendReminders({ store, notify, clock = Date.now }: ReminderOptions): number {
  const now = clock();
  const { classes, bookings } = store.read();
  let sent = 0;
  for (const cls of classes) {
    if (cls.startsAt <= now || cls.startsAt > now + DAY) continue;
    for (const booking of bookings) {
      if (booking.classId !== cls.id || booking.status === 'cancelled') continue;
      notify({ to: booking.memberId, kind: 'reminder', classId: cls.id, places: booking.places ?? 1 });
      sent += 1;
    }
  }
  return sent;
}
