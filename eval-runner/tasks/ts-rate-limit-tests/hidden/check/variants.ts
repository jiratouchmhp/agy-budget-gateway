// The limiter as it was handed out, and a second correct one.
export const TYPES = `export type Clock = () => number;

export interface LimiterOptions {
  limit: number;
  windowMs: number;
  clock?: Clock;
}

export interface TakeResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}
`;

export const ORIGINAL = `import type { Clock, LimiterOptions, TakeResult } from './types.ts';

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
    return this.#entries.size;
  }

  take(key: string, cost = 1): TakeResult {
    if (!Number.isInteger(cost) || cost < 1 || cost > this.#limit) {
      throw new RangeError(\`cost must be between 1 and \${this.#limit}\`);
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

  /** Time until \`needed\` units have run out. Entries are in time order. */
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
`;

export const OTHER_CORRECT = `import type { Clock, LimiterOptions, TakeResult } from './types.ts';

interface Client {
  used: number;
  /** What was taken and when, oldest first. */
  history: { time: number; units: number }[];
}

/** Same promises, other design: each client has a running total, and old units leave it on the next look. */
export class Limiter {
  private readonly clients: Record<string, Client> = Object.create(null);
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly clock: Clock;
  private seen: number | null = null;

  constructor(options: LimiterOptions) {
    this.limit = options.limit;
    this.windowMs = options.windowMs;
    this.clock = options.clock ?? (() => Date.now());
  }

  get size(): number {
    return Object.keys(this.clients).length;
  }

  take(key: string, cost: number = 1): TakeResult {
    if (typeof cost !== 'number' || cost % 1 !== 0 || cost <= 0) throw new RangeError('bad cost');
    if (cost > this.limit) throw new RangeError('too expensive');
    const id = key.toLowerCase().trim();
    const now = this.tick();
    const client = this.look(id, now) ?? { used: 0, history: [] };
    const free = this.limit - client.used;
    if (cost > free) {
      let missing = cost - free;
      let next = 0;
      while (missing > client.history[next].units) missing -= client.history[next++].units;
      return { allowed: false, remaining: free, retryAfterMs: client.history[next].time + this.windowMs - now };
    }
    client.used += cost;
    client.history.push({ time: now, units: cost });
    this.clients[id] = client;
    return { allowed: true, remaining: free - cost, retryAfterMs: 0 };
  }

  peek(key: string): number {
    return this.limit - (this.look(key.toLowerCase().trim(), this.tick())?.used ?? 0);
  }

  sweep(): number {
    const now = this.tick();
    const idle = Object.keys(this.clients).filter((id) => this.look(id, now)?.used === 0);
    for (const id of idle) delete this.clients[id];
    return idle.length;
  }

  private look(id: string, now: number): Client | undefined {
    const client = this.clients[id];
    while (client?.history.length && now - client.history[0].time >= this.windowMs) {
      client.used -= client.history.shift()!.units;
    }
    return client;
  }

  private tick(): number {
    const now = this.clock();
    if (this.seen === null || now > this.seen) this.seen = now;
    return this.seen;
  }
}
`;
