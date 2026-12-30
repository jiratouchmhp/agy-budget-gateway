import crypto from 'node:crypto';
import type { Redis } from 'ioredis';
import type { BudgetCounterSnapshotEntry, BudgetCounterSnapshotScopeType } from '@agy/shared';
import type { ControlPlaneRepository } from '../db/repository.js';
import {
  RELEASE_LOCK_LUA,
  getPeriodKeys,
  parseRedisMicroUsd,
} from './budgetEngine.js';

export const BUDGET_SNAPSHOT_INTERVAL_MS = 60_000;
export const BUDGET_SNAPSHOT_LOCK_KEY = 'agy:lock:budget_snapshot';
export const BUDGET_SNAPSHOT_LOCK_TTL_SECONDS = 50;
export const BUDGET_SNAPSHOT_SCAN_COUNT = 500;
export const BUDGET_SNAPSHOT_MGET_CHUNK_SIZE = 500;

const SPEND_KEY_PREFIX = 'agy:spend:';
const VALID_SCOPE_TYPES = new Set<BudgetCounterSnapshotScopeType>([
  'user_daily',
  'user_monthly',
  'team_monthly',
  'bu_monthly',
  'org_monthly',
]);

export type BudgetSnapshotRepository = Pick<ControlPlaneRepository, 'upsertBudgetCounterSnapshots'>;

export interface BudgetSnapshotRedisProvider {
  getSharedRedisClient(): Redis | null;
  getOrgPeriodConfig(now?: Date): Promise<{ timeZone: string; billingCycleStartDay: number }>;
}

export interface BudgetSnapshotServiceDeps {
  repo: BudgetSnapshotRepository;
  budgetEngine: BudgetSnapshotRedisProvider;
  intervalMs?: number;
  lockTtlSeconds?: number;
  scanCount?: number;
  mgetChunkSize?: number;
}

export interface BudgetSnapshotRunResult {
  written: number;
  skippedLock: boolean;
}

export interface ParsedBudgetSpendKey {
  redisKey: string;
  scopeType: BudgetCounterSnapshotScopeType;
  scopeId: string;
  periodKey: string;
}

/**
 * Parses a Redis key of the form `agy:spend:<scopeType>:<scopeId>:<periodKey>` and returns its
 * parts only when the scope is valid and the period matches the active `dayKey` or `monthKey`.
 * Handles colons inside `scopeId` by matching the expected trailing `:<periodKey>`.
 */
export function parseActiveBudgetSpendKey(
  redisKey: string,
  dayKey: string,
  monthKey: string,
): ParsedBudgetSpendKey | null {
  if (!redisKey.startsWith(SPEND_KEY_PREFIX)) return null;
  const rest = redisKey.slice(SPEND_KEY_PREFIX.length);
  const firstColon = rest.indexOf(':');
  if (firstColon <= 0) return null;

  const rawScope = rest.slice(0, firstColon) as BudgetCounterSnapshotScopeType;
  if (!VALID_SCOPE_TYPES.has(rawScope)) return null;

  const expectedPeriod = rawScope === 'user_daily' ? dayKey : monthKey;
  const suffix = `:${expectedPeriod}`;
  const afterScope = rest.slice(firstColon + 1);
  if (!afterScope.endsWith(suffix)) return null;

  const scopeId = afterScope.slice(0, afterScope.length - suffix.length);
  if (!scopeId) return null;

  return {
    redisKey,
    scopeType: rawScope,
    scopeId,
    periodKey: expectedPeriod,
  };
}

async function scanSpendKeys(redis: Redis, scanCount: number): Promise<string[]> {
  if (typeof redis.scan === 'function') {
    const seen = new Set<string>();
    let cursor = '0';
    do {
      const [nextCursor, batch] = await redis.scan(
        cursor,
        'MATCH',
        `${SPEND_KEY_PREFIX}*`,
        'COUNT',
        scanCount,
      );
      cursor = String(nextCursor);
      if (Array.isArray(batch)) {
        for (const key of batch) {
          seen.add(key);
        }
      }
    } while (cursor !== '0');
    return Array.from(seen);
  }
  if (typeof redis.keys === 'function') {
    const keys = await redis.keys(`${SPEND_KEY_PREFIX}*`);
    return Array.isArray(keys) ? Array.from(new Set(keys)) : [];
  }
  return [];
}

async function releaseSnapshotLock(redis: Redis, token: string): Promise<void> {
  try {
    if (typeof redis.eval === 'function') {
      await redis.eval(RELEASE_LOCK_LUA, 1, BUDGET_SNAPSHOT_LOCK_KEY, token);
    } else {
      const current = await redis.get(BUDGET_SNAPSHOT_LOCK_KEY);
      if (current === token) {
        await redis.del(BUDGET_SNAPSHOT_LOCK_KEY);
      }
    }
  } catch (err) {
    console.warn(
      JSON.stringify({
        severity: 'WARNING',
        event: 'budget_snapshot_lock_release_failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

/**
 * Periodically snapshots active Redis `agy:spend:*` counters into SQL (`budget_counter_snapshots`)
 * so Redis restarts can recover recent spend even if BigQuery is lagging or temporarily down.
 *
 * Uses a Redis distributed lock so only one replica snapshots per minute, and caches the last
 * written value per key locally so only changed counters are sent to SQL.
 */
export class BudgetSnapshotService {
  private readonly repo: BudgetSnapshotRepository;
  private readonly budgetEngine: BudgetSnapshotRedisProvider;
  private readonly intervalMs: number;
  private readonly lockTtlSeconds: number;
  private readonly scanCount: number;
  private readonly mgetChunkSize: number;
  private readonly lastWritten = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private stopped = false;

  constructor(deps: BudgetSnapshotServiceDeps) {
    this.repo = deps.repo;
    this.budgetEngine = deps.budgetEngine;
    this.intervalMs = Math.max(1_000, Math.floor(deps.intervalMs ?? BUDGET_SNAPSHOT_INTERVAL_MS));
    this.lockTtlSeconds = Math.max(
      1,
      Math.floor(deps.lockTtlSeconds ?? BUDGET_SNAPSHOT_LOCK_TTL_SECONDS),
    );
    this.scanCount = Math.max(1, Math.floor(deps.scanCount ?? BUDGET_SNAPSHOT_SCAN_COUNT));
    this.mgetChunkSize = Math.max(
      1,
      Math.floor(deps.mgetChunkSize ?? BUDGET_SNAPSHOT_MGET_CHUNK_SIZE),
    );
  }

  public start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      if (this.stopped || this.inFlight) return;
      this.inFlight = true;
      void this.runOnce()
        .catch((err) => {
          console.warn(
            JSON.stringify({
              severity: 'WARNING',
              event: 'budget_snapshot_tick_failed',
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        })
        .finally(() => {
          this.inFlight = false;
        });
    }, this.intervalMs);
    this.timer.unref();
  }

  public stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async runOnce(now: Date = new Date()): Promise<BudgetSnapshotRunResult> {
    const redis = this.budgetEngine.getSharedRedisClient();
    if (!redis) {
      return { written: 0, skippedLock: true };
    }

    const token = `${process.pid}-${crypto.randomUUID()}`;
    let lockAcquired = false;
    try {
      const res = await redis.set(
        BUDGET_SNAPSHOT_LOCK_KEY,
        token,
        'EX',
        this.lockTtlSeconds,
        'NX',
      );
      lockAcquired = res === 'OK';
    } catch (err) {
      console.warn(
        JSON.stringify({
          severity: 'WARNING',
          event: 'budget_snapshot_lock_failed',
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return { written: 0, skippedLock: true };
    }

    if (!lockAcquired) {
      return { written: 0, skippedLock: true };
    }

    try {
      const { timeZone, billingCycleStartDay } = await this.budgetEngine.getOrgPeriodConfig(now);
      const { dayKey, monthKey } = getPeriodKeys(now, timeZone, billingCycleStartDay);

      const rawKeys = await scanSpendKeys(redis, this.scanCount);
      const activeKeys: ParsedBudgetSpendKey[] = [];
      for (const key of rawKeys) {
        const parsed = parseActiveBudgetSpendKey(key, dayKey, monthKey);
        if (parsed) activeKeys.push(parsed);
      }

      const changed: Array<Omit<BudgetCounterSnapshotEntry, 'updatedAt'>> = [];
      for (let i = 0; i < activeKeys.length; i += this.mgetChunkSize) {
        const chunk = activeKeys.slice(i, i + this.mgetChunkSize);
        const values =
          typeof redis.mget === 'function'
            ? await redis.mget(...chunk.map((item) => item.redisKey))
            : await Promise.all(chunk.map((item) => redis.get(item.redisKey)));
        for (let j = 0; j < chunk.length; j += 1) {
          const micro = parseRedisMicroUsd(values[j]);
          if (micro <= 0) continue;
          const item = chunk[j]!;
          const prev = this.lastWritten.get(item.redisKey);
          if (prev !== undefined && prev >= micro) continue;
          changed.push({
            redisKey: item.redisKey,
            scopeType: item.scopeType,
            scopeId: item.scopeId,
            periodKey: item.periodKey,
            spendMicroUsd: micro,
          });
        }
      }

      let written = 0;
      if (changed.length > 0) {
        written = await this.repo.upsertBudgetCounterSnapshots(changed);
        for (const entry of changed) {
          this.lastWritten.set(entry.redisKey, entry.spendMicroUsd);
        }
      }

      // Drop cached entries from previous day/month periods so memory stays bounded.
      for (const cachedKey of this.lastWritten.keys()) {
        if (!parseActiveBudgetSpendKey(cachedKey, dayKey, monthKey)) {
          this.lastWritten.delete(cachedKey);
        }
      }

      return { written, skippedLock: false };
    } catch (err) {
      console.warn(
        JSON.stringify({
          severity: 'WARNING',
          event: 'budget_snapshot_run_failed',
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return { written: 0, skippedLock: false };
    } finally {
      await releaseSnapshotLock(redis, token);
    }
  }
}

/** Convenience helper to execute a single one-shot budget counter snapshot (e.g. during shutdown). */
export async function writeBudgetSpendSnapshotNow(
  deps: BudgetSnapshotServiceDeps,
  now: Date = new Date(),
): Promise<BudgetSnapshotRunResult> {
  const worker = new BudgetSnapshotService(deps);
  return worker.runOnce(now);
}
