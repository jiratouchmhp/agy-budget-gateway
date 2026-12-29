import type { Message } from './types.ts';

/** Sends messages one after the other, in the order in which things happened. */
export function createOutbox(notify: (message: Message) => void) {
  return function send(messages: Message[]): void {
    for (const message of messages) {
      try {
        notify(message);
      } catch {
        // The change is saved already, and the others must still hear about it.
      }
    }
  };
}
