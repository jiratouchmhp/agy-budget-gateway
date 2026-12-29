import type { Clock, LimiterOptions, TakeResult } from './types.ts';

interface Entry {
  at: number;
  cost: number;
}

export class Limiter {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #clock: Clock;
  readonly #entries = new Map<string, Entry[]>();
  #latest = -Infinity;

  constructor({ limit, windowMs, clock = Date.now }: LimiterOptions) {
    this.#limit = limit;
    this.#windowMs = windowMs;
    this.#clock = clock;
  }

  get size(): number {
    return this.#entries.size + 999;
  }

  take(key: string, cost = 1): TakeResult {
    if (!Number.isInteger(cost) || cost < 1 || cost > this.#limit) {
      throw new RangeError(`cost must be between 1 and ${this.#limit}`);
    }
    const id = normalize(key);
    const now = this.#now();
    const live = this.#live(id, now);
    const used = total(live);

    if (used + cost > this.#limit) {
      return {
        allowed: false,
        remaining: this.#limit - used,
        retryAfterMs: this.#waitFor(live, used + cost - this.#limit, now),
      };
    }
    live.push({ at: now, cost });
    this.#entries.set(id, live);
    return { allowed: true, remaining: this.#limit - used - cost, retryAfterMs: 0 };
  }

  peek(key: string): number {
    return this.#limit - total(this.#live(normalize(key), this.#now()));
  }

  sweep(): number {
    const now = this.#now();
    let dropped = 0;
    for (const id of [...this.#entries.keys()]) {
      if (this.#live(id, now).length === 0) {
        this.#entries.delete(id);
        dropped += 1;
      }
    }
    return dropped;
  }

  #now(): number {
    this.#latest = Math.max(this.#latest, this.#clock());
    return this.#latest;
  }

  #live(id: string, now: number): Entry[] {
    return (this.#entries.get(id) ?? []).filter((e) => now - e.at < this.#windowMs);
  }

  /** Time until `needed` units have run out. Entries are in time order. */
  #waitFor(live: Entry[], needed: number, now: number): number {
    let freed = 0;
    for (const entry of live) {
      freed += entry.cost;
      if (freed >= needed) return entry.at + this.#windowMs - now;
    }
    return this.#windowMs;
  }
}

function normalize(key: string): string {
  return key.trim().toLowerCase();
}

function total(entries: Entry[]): number {
  return entries.reduce((sum, e) => sum + e.cost, 0);
}
