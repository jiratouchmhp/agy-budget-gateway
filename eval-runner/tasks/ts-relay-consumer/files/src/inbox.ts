export interface Inbox {
  has(messageId: string): boolean;
  markProcessed(messageId: string): void;
}

/** In-memory inbox backed by a Set. */
export class MemoryInbox implements Inbox {
  readonly #seen: Set<string>;

  constructor(initial: Iterable<string> = []) {
    this.#seen = new Set(initial);
  }

  has(messageId: string): boolean {
    return this.#seen.has(messageId);
  }

  markProcessed(messageId: string): void {
    this.#seen.add(messageId);
  }

  all(): string[] {
    return [...this.#seen];
  }
}
