import type { Message } from './types.ts';

/** Sends messages one after the other, in the order in which things happened. */
export function createOutbox(notify: (message: Message) => void) {
  const waiting: Message[] = [];
  let sending = false;

  return function send(messages: Message[]): void {
    waiting.push(...messages);
    // A call from inside `notify` only adds its messages. The loop below gets to them.
    if (sending) return;
    sending = true;
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      try {
        notify(next);
      } catch {
        // The change is saved already, and the others must still hear about it.
      }
    }
    sending = false;
  };
}
