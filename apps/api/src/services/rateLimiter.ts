import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Redis, type RedisOptions } from 'ioredis';

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  remaining: number;
  limit: number;
  windowSeconds: number;
  resetEpochSec: number;
  retryAfterSeconds: number;
}

export interface RateLimiterOptions {
  redis?: Redis | null;
  redisUrl?: string;
  redisOptions?: RedisOptions;
  keyPrefix?: string;
  now?: () => number;
}

interface MemoryBucket {
  count: number;
  expiresAtSec: number;
}

const MAX_MEMORY_BUCKETS = 4096;

/**
 * Redis-backed fixed-window rate limiter with automatic, zero-crash in-memory Map fallback.
 * Used to protect high-risk public auth & device enrollment endpoints (SEC-08).
 */
export class FixedWindowRateLimiter {
  private readonly keyPrefix: string;
  private readonly now: () => number;
  private readonly memoryBuckets = new Map<string, MemoryBucket>();
  private redis: Redis | null = null;
  private readonly ownsRedis: boolean;
  private redisReady = false;

  constructor(options: RateLimiterOptions = {}) {
    this.keyPrefix = options.keyPrefix ?? 'agy:rl';
    this.now = options.now ?? (() => Date.now());

    if (options.redis) {
      this.redis = options.redis;
      this.ownsRedis = false;
      this.redisReady = true;
    } else if (options.redisUrl && options.redisUrl.trim().length > 0) {
      const client = new Redis(options.redisUrl, {
        ...options.redisOptions,
        maxRetriesPerRequest: 1,
        connectTimeout: 2_000,
        commandTimeout: 1_000,
        lazyConnect: true,
      });
      client.on('error', () => {
        this.redisReady = false;
      });
      client.on('close', () => {
        this.redisReady = false;
      });
      client.on('end', () => {
        this.redisReady = false;
      });
      client.on('ready', () => {
        this.redisReady = true;
      });
      this.redis = client;
      this.ownsRedis = true;
    } else {
      this.ownsRedis = false;
    }
  }

  public async init(): Promise<void> {
    if (!this.ownsRedis || !this.redis) return;
    try {
      await this.redis.connect();
      this.redisReady = true;
    } catch {
      this.redisReady = false;
    }
  }

  public async close(): Promise<void> {
    if (this.ownsRedis && this.redis) {
      const client = this.redis;
      this.redis = null;
      this.redisReady = false;
      if (typeof client.quit === 'function') {
        await client.quit().catch(() => {
          if (typeof client.disconnect === 'function') {
            client.disconnect();
          }
        });
      } else if (typeof client.disconnect === 'function') {
        client.disconnect();
      }
    }
    this.memoryBuckets.clear();
  }

  private canUseRedis(): boolean {
    if (!this.redis || !this.redisReady) return false;
    if (typeof this.redis.incr !== 'function' || typeof this.redis.expire !== 'function') {
      return false;
    }
    if (this.ownsRedis && this.redis.status !== 'ready') {
      return false;
    }
    return true;
  }

  private computeWindow(bucket: string, windowSeconds: number): {
    key: string;
    nowSec: number;
    resetEpochSec: number;
    retryAfterSeconds: number;
  } {
    const safeWindow = Math.max(1, Math.floor(windowSeconds));
    const nowSec = Math.floor(this.now() / 1000);
    const windowId = Math.floor(nowSec / safeWindow);
    const resetEpochSec = (windowId + 1) * safeWindow;
    const retryAfterSeconds = Math.max(1, resetEpochSec - nowSec);
    return {
      key: `${this.keyPrefix}:${bucket}:${windowId}`,
      nowSec,
      resetEpochSec,
      retryAfterSeconds,
    };
  }

  private pruneMemoryBuckets(nowSec: number): void {
    if (this.memoryBuckets.size < MAX_MEMORY_BUCKETS) return;
    for (const [k, entry] of this.memoryBuckets.entries()) {
      if (entry.expiresAtSec <= nowSec) {
        this.memoryBuckets.delete(k);
      }
    }
    // Bound worst-case memory if bombarded with unique keys within a single window
    if (this.memoryBuckets.size >= MAX_MEMORY_BUCKETS) {
      const toDelete = this.memoryBuckets.size - Math.floor(MAX_MEMORY_BUCKETS / 2);
      let removed = 0;
      for (const k of this.memoryBuckets.keys()) {
        this.memoryBuckets.delete(k);
        removed += 1;
        if (removed >= toDelete) break;
      }
    }
  }

  /**
   * Increments the fixed-window counter for `bucket` and returns whether the request is allowed.
   */
  public async consume(
    bucket: string,
    limit: number,
    windowSeconds: number,
  ): Promise<RateLimitResult> {
    const safeLimit = Math.max(1, Math.floor(limit));
    const safeWindow = Math.max(1, Math.floor(windowSeconds));
    const { key, nowSec, resetEpochSec, retryAfterSeconds } = this.computeWindow(
      bucket,
      safeWindow,
    );

    if (this.canUseRedis() && this.redis) {
      try {
        const count = Number(await this.redis.incr(key));
        if (count === 1) {
          await this.redis.expire(key, safeWindow + 5);
        }
        return {
          allowed: count <= safeLimit,
          count,
          remaining: Math.max(0, safeLimit - count),
          limit: safeLimit,
          windowSeconds: safeWindow,
          resetEpochSec,
          retryAfterSeconds,
        };
      } catch {
        // Fall through cleanly to in-memory fixed-window bucket on Redis error
      }
    }

    this.pruneMemoryBuckets(nowSec);
    const existing = this.memoryBuckets.get(key);
    const nextCount =
      existing && existing.expiresAtSec > nowSec ? existing.count + 1 : 1;
    this.memoryBuckets.set(key, { count: nextCount, expiresAtSec: resetEpochSec });

    return {
      allowed: nextCount <= safeLimit,
      count: nextCount,
      remaining: Math.max(0, safeLimit - nextCount),
      limit: safeLimit,
      windowSeconds: safeWindow,
      resetEpochSec,
      retryAfterSeconds,
    };
  }

  /**
   * Inspects the current fixed-window counter without incrementing (e.g. failed-login lockout check).
   * Returns `allowed: false` once `count >= limit`.
   */
  public async peek(
    bucket: string,
    limit: number,
    windowSeconds: number,
  ): Promise<RateLimitResult> {
    const safeLimit = Math.max(1, Math.floor(limit));
    const safeWindow = Math.max(1, Math.floor(windowSeconds));
    const { key, nowSec, resetEpochSec, retryAfterSeconds } = this.computeWindow(
      bucket,
      safeWindow,
    );

    if (this.canUseRedis() && this.redis && typeof this.redis.get === 'function') {
      try {
        const raw = await this.redis.get(key);
        const count = raw ? Math.max(0, Number.parseInt(raw, 10) || 0) : 0;
        return {
          allowed: count < safeLimit,
          count,
          remaining: Math.max(0, safeLimit - count),
          limit: safeLimit,
          windowSeconds: safeWindow,
          resetEpochSec,
          retryAfterSeconds,
        };
      } catch {
        // Fall through cleanly to in-memory store
      }
    }

    const existing = this.memoryBuckets.get(key);
    const count = existing && existing.expiresAtSec > nowSec ? existing.count : 0;
    return {
      allowed: count < safeLimit,
      count,
      remaining: Math.max(0, safeLimit - count),
      limit: safeLimit,
      windowSeconds: safeWindow,
      resetEpochSec,
      retryAfterSeconds,
    };
  }

  /**
   * Records a failed attempt against a lockout bucket (e.g. failed password login per email).
   */
  public async recordFailure(
    bucket: string,
    limit: number,
    windowSeconds: number,
  ): Promise<RateLimitResult> {
    return this.consume(bucket, limit, windowSeconds);
  }

  /**
   * Clears the current fixed-window bucket (e.g. after a successful authentication).
   */
  public async reset(bucket: string, windowSeconds: number): Promise<void> {
    const safeWindow = Math.max(1, Math.floor(windowSeconds));
    const { key } = this.computeWindow(bucket, safeWindow);
    this.memoryBuckets.delete(key);
    if (this.canUseRedis() && this.redis && typeof this.redis.del === 'function') {
      try {
        await this.redis.del(key);
      } catch {
        // Ignore Redis cleanup failure
      }
    }
  }
}

const appRateLimiters = new WeakMap<FastifyInstance, FixedWindowRateLimiter>();

export function setAppRateLimiter(
  app: FastifyInstance,
  limiter: FixedWindowRateLimiter,
): void {
  appRateLimiters.set(app, limiter);
}

export function getAppRateLimiter(
  app: FastifyInstance,
): FixedWindowRateLimiter | undefined {
  return appRateLimiters.get(app);
}

export function extractClientIp(req: FastifyRequest, trustedProxyHops = 1): string {
  const rawFwd = req.headers['x-forwarded-for'];
  const headerVal = Array.isArray(rawFwd) ? rawFwd.join(',') : (rawFwd ?? '');
  const parts = headerVal
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const hops = Math.max(1, Math.floor(trustedProxyHops));
  const selectedFwd = parts.length > 0 ? parts[Math.max(0, parts.length - hops)] : '';
  const ip = (selectedFwd || req.ip || 'unknown').trim();
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

export function sendRateLimitedReply(
  reply: FastifyReply,
  result: RateLimitResult,
  message = 'Too many requests. Please retry later.',
): FastifyReply {
  reply.header('Retry-After', String(result.retryAfterSeconds));
  reply.header('X-RateLimit-Limit', String(result.limit));
  reply.header('X-RateLimit-Remaining', '0');
  reply.header('X-RateLimit-Reset', String(result.resetEpochSec));
  return reply.code(429).send({
    error: message,
    code: 'RATE_LIMITED',
    retryAfterSeconds: result.retryAfterSeconds,
  });
}
