import crypto from 'node:crypto';
import fs from 'node:fs';
import { Redis, type RedisOptions } from 'ioredis';
import {
  DEFAULT_BUDGET_THRESHOLDS,
  DEFAULT_DOWNGRADE_MAP,
  DEPRECATED_LEGACY_MODEL_IDS,
  NO_DOWNGRADE_SENTINEL,
  addDaysToDateKey,
  computeActiveTopupUsd,
  computeBudgetStatus,
  computeEffectiveLimitUsd,
  computeUtilizationPct,
  isModelSelectableForRouting,
  microUsdToUsd,
  normalizeEffortLevels,
  resolveModelAlias,
  usdToMicroUsd,
  type AlertActionTaken,
  type BudgetAlertEvent,
  type BudgetCounterSnapshotEntry,
  type BudgetCounterSnapshotScopeType,
  type BudgetDecision,
  type BudgetPolicy,
  type EnforcementScope,
  type ModelCatalogEntry,
  type OpsSettings,
  type ScopeCheckSnapshot,
  type ScopeType,
  type ServiceAccount,
  type Team,
  type TopUpGrant,
  type User,
  type UserTeamMembership,
} from '@agy/shared';
import type { AppConfig } from '../config.js';
import type { ControlPlaneRepository, ScopeSpendRollup } from '../db/repository.js';
import type { BrokerJwks } from './brokerCrypto.js';

export class BudgetServiceUnavailableError extends Error {
  public readonly statusCode = 503;
  public readonly code = 'BUDGET_ENGINE_UNAVAILABLE';
  constructor(message: string) {
    super(message);
    this.name = 'BudgetServiceUnavailableError';
  }
}

// Making a formatter takes about 0.1 ms. Lists ask for the same one several times per person, so keep them.
const CHECKED_ZONES = new Map<string, string>();
const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function formatterFor(kind: 'day' | 'second', timeZone: string): Intl.DateTimeFormat {
  const key = `${kind}:${timeZone}`;
  let f = FORMATTERS.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      ...(kind === 'second'
        ? { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }
        : {}),
    });
    if (FORMATTERS.size < 1000) FORMATTERS.set(key, f);
  }
  return f;
}

export function normalizeTimeZone(tz?: string | null): string {
  const candidate = (tz ?? '').trim();
  if (!candidate || candidate.toUpperCase() === 'UTC') return 'UTC';
  const known = CHECKED_ZONES.get(candidate);
  if (known) return known;
  let zone = 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate }).format(new Date(0));
    zone = candidate;
  } catch {
    // An unknown zone counts as UTC; do not cache invalid names so they cannot fill the map.
    return 'UTC';
  }
  if (CHECKED_ZONES.size < 500) CHECKED_ZONES.set(candidate, zone);
  return zone;
}

export function getUtcBillingMonth(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7);
}

export function getUtcDateKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function getDateKeyInTz(now: Date = new Date(), tz?: string | null): string {
  const safeTz = normalizeTimeZone(tz);
  if (safeTz === 'UTC') return getUtcDateKey(now);
  const parts = formatterFor('day', safeTz).formatToParts(now);
  const y = parts.find((p) => p.type === 'year')?.value ?? String(now.getUTCFullYear());
  const m = parts.find((p) => p.type === 'month')?.value ?? String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = parts.find((p) => p.type === 'day')?.value ?? String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function normalizeBillingCycleStartDay(raw?: number | null): number {
  if (raw === null || raw === undefined || typeof raw !== 'number' || !Number.isFinite(raw)) {
    return 1;
  }
  const intVal = Math.trunc(raw);
  return intVal >= 1 && intVal <= 28 ? intVal : 1;
}

export function getMonthKey(
  now: Date = new Date(),
  tz?: string | null,
  billingCycleStartDay = 1,
): string {
  const dateKey = getDateKeyInTz(now, tz);
  const startDay = normalizeBillingCycleStartDay(billingCycleStartDay);
  if (startDay === 1) {
    return dateKey.slice(0, 7);
  }
  const [yStr, mStr, dStr] = dateKey.split('-');
  let cycleYear = Number(yStr);
  let cycleMonth = Number(mStr);
  const localDay = Number(dStr);
  if (localDay < startDay) {
    if (cycleMonth === 1) {
      cycleYear -= 1;
      cycleMonth = 12;
    } else {
      cycleMonth -= 1;
    }
  }
  return `${String(cycleYear).padStart(4, '0')}-${String(cycleMonth).padStart(2, '0')}`;
}

export function getBillingMonthInTz(
  now: Date = new Date(),
  tz?: string | null,
  billingCycleStartDay = 1,
): string {
  return getMonthKey(now, tz, billingCycleStartDay);
}

/**
 * Returns the UTC ISO timestamp corresponding to `00:00:00` on `YYYY-MM-DD` in `tz`.
 */
export function getLocalMidnightIsoInTz(dateKey: string, tz?: string | null): string {
  const safeTz = normalizeTimeZone(tz);
  const [yStr, mStr, dStr] = dateKey.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const approxUtcMs = Date.UTC(y, m - 1, d, 0, 0, 0, 0);
  if (safeTz === 'UTC') return new Date(approxUtcMs).toISOString();
  const offsetAt = (ms: number): number => {
    const parts = formatterFor('second', safeTz).formatToParts(new Date(ms));
    const py = Number(parts.find((p) => p.type === 'year')?.value ?? y);
    const pm = Number(parts.find((p) => p.type === 'month')?.value ?? m);
    const pd = Number(parts.find((p) => p.type === 'day')?.value ?? d);
    const rawHour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
    const ph = rawHour === 24 ? 0 : rawHour;
    const pmin = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
    const psec = Number(parts.find((p) => p.type === 'second')?.value ?? 0);
    const asUtcMs = Date.UTC(py, pm - 1, pd, ph, pmin, psec, 0);
    return asUtcMs - ms;
  };
  // Second pass handles DST transition days where the offset at local midnight differs from UTC midnight.
  const firstCandidate = approxUtcMs - offsetAt(approxUtcMs);
  let candidate = approxUtcMs - offsetAt(firstCandidate);
  // Handle spring-forward-at-midnight DST transitions (e.g. America/Havana, America/Santiago)
  // where 00:00:00 does not exist and the second pass lands on 23:00:00 of the prior local day.
  if (getDateKeyInTz(new Date(candidate), safeTz) < dateKey) {
    let lo = candidate;
    let hi = candidate + 4 * 3_600_000;
    while (hi - lo > 60_000) {
      const mid = lo + Math.floor((hi - lo) / 2 / 60_000) * 60_000;
      if (getDateKeyInTz(new Date(mid), safeTz) < dateKey) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    candidate = hi;
  } else {
    // Handle fall-back-at-midnight DST transitions where 00:00 occurs twice: pick the first instant.
    const oneHourEarlier = candidate - 3_600_000;
    if (getDateKeyInTz(new Date(oneHourEarlier), safeTz) === dateKey) {
      const earlierParts = formatterFor('second', safeTz).formatToParts(new Date(oneHourEarlier));
      const rawH = Number(earlierParts.find((p) => p.type === 'hour')?.value ?? 99);
      const eh = rawH === 24 ? 0 : rawH;
      const em = Number(earlierParts.find((p) => p.type === 'minute')?.value ?? 99);
      const es = Number(earlierParts.find((p) => p.type === 'second')?.value ?? 99);
      if (eh === 0 && em === 0 && es === 0) {
        candidate = oneHourEarlier;
      }
    }
  }
  return new Date(candidate).toISOString();
}

/**
 * Computes the UTC ISO expiry timestamp for a daily user top-up at local midnight (`00:00:00`)
 * in the organization's reset timezone. Grants granted at or after 18:00 local time include an
 * extra day so late-evening approvals last through the next full day.
 */
export function computeDailyTopUpExpiresAt(
  now: Date,
  durationDays: number,
  tz?: string | null,
): string {
  const safeTz = normalizeTimeZone(tz);
  const safeDays = Math.max(1, Math.trunc(Number.isFinite(durationDays) ? durationDays : 1));
  const todayKey = getDateKeyInTz(now, safeTz);
  let localHour: number;
  if (safeTz === 'UTC') {
    localHour = now.getUTCHours();
  } else {
    const rawHour = Number(
      formatterFor('second', safeTz).formatToParts(now).find((p) => p.type === 'hour')?.value ?? 0,
    );
    localHour = rawHour === 24 ? 0 : rawHour;
  }
  const extraDay = localHour >= 18 ? 1 : 0;
  const endDateKey = addDaysToDateKey(todayKey, safeDays + extraDay);
  return getLocalMidnightIsoInTz(endDateKey, safeTz);
}

export function getUtcMonthStartIso(now: Date = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0)).toISOString();
}

export function getUtcDayStartIso(now: Date = new Date()): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0),
  ).toISOString();
}

export function getMonthStartIsoInTz(
  now: Date = new Date(),
  tz?: string | null,
  billingCycleStartDay = 1,
): string {
  const safeTz = normalizeTimeZone(tz);
  const startDay = normalizeBillingCycleStartDay(billingCycleStartDay);
  if (safeTz === 'UTC' && startDay === 1) return getUtcMonthStartIso(now);
  const monthKey = getMonthKey(now, safeTz, startDay);
  return getLocalMidnightIsoInTz(`${monthKey}-${String(startDay).padStart(2, '0')}`, safeTz);
}

export function getDayStartIsoInTz(now: Date = new Date(), tz?: string | null): string {
  const safeTz = normalizeTimeZone(tz);
  if (safeTz === 'UTC') return getUtcDayStartIso(now);
  return getLocalMidnightIsoInTz(getDateKeyInTz(now, safeTz), safeTz);
}

export interface BillingPeriodKeys {
  dayKey: string;
  monthKey: string;
  dayStartIso: string;
  monthStartIso: string;
}

export function getNextBillingCycleResetIso(
  now: Date = new Date(),
  tz?: string | null,
  billingCycleStartDay = 1,
): string {
  const safeTz = normalizeTimeZone(tz);
  const startDay = normalizeBillingCycleStartDay(billingCycleStartDay);
  const baseMonthKey = getMonthKey(now, safeTz, startDay);
  const [yStr, mStr] = baseMonthKey.split('-');
  let nextYear = Number(yStr);
  let nextMonth = Number(mStr) + 1;
  if (nextMonth > 12) {
    nextMonth = 1;
    nextYear += 1;
  }
  const nextDateKey = `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}-${String(startDay).padStart(2, '0')}`;
  return getLocalMidnightIsoInTz(nextDateKey, safeTz);
}

export function resolveEffectiveBillingCycleStartDay(
  ops: Pick<
    OpsSettings,
    'billingCycleStartDay' | 'pendingBillingCycleStartDay' | 'pendingBillingCycleEffectiveAt'
  >,
  now: Date = new Date(),
): {
  billingCycleStartDay: number;
  pendingBillingCycleStartDay: number | null;
  pendingBillingCycleEffectiveAt: string | null;
  shouldPromote: boolean;
} {
  const activeDay = normalizeBillingCycleStartDay(ops.billingCycleStartDay ?? 1);
  const rawPendingDay = ops.pendingBillingCycleStartDay;
  const rawEffectiveAt = ops.pendingBillingCycleEffectiveAt?.trim() || null;
  if (rawPendingDay === null || rawPendingDay === undefined || !rawEffectiveAt) {
    return {
      billingCycleStartDay: activeDay,
      pendingBillingCycleStartDay:
        rawPendingDay === null || rawPendingDay === undefined
          ? null
          : normalizeBillingCycleStartDay(rawPendingDay),
      pendingBillingCycleEffectiveAt: rawEffectiveAt,
      shouldPromote: false,
    };
  }
  const pendingDay = normalizeBillingCycleStartDay(rawPendingDay);
  const effectiveMs = Date.parse(rawEffectiveAt);
  if (Number.isFinite(effectiveMs) && effectiveMs <= now.getTime()) {
    return {
      billingCycleStartDay: pendingDay,
      pendingBillingCycleStartDay: null,
      pendingBillingCycleEffectiveAt: null,
      shouldPromote: true,
    };
  }
  return {
    billingCycleStartDay: activeDay,
    pendingBillingCycleStartDay: pendingDay,
    pendingBillingCycleEffectiveAt: rawEffectiveAt,
    shouldPromote: false,
  };
}

export function buildBudgetAlertDedupKey(
  scope: EnforcementScope,
  scopeId: string,
  period: string,
  limitMicroUsd: number,
  thresholdPct: number,
): string {
  const safeLimitMicro = Math.max(0, Math.round(limitMicroUsd));
  return `${scope}:${scopeId}:${period}:${safeLimitMicro}:${thresholdPct}`;
}

export function getPeriodKeys(
  now: Date = new Date(),
  tz?: string | null,
  billingCycleStartDay = 1,
): BillingPeriodKeys {
  const safeTz = normalizeTimeZone(tz);
  const startDay = normalizeBillingCycleStartDay(billingCycleStartDay);
  const dayKey = getDateKeyInTz(now, safeTz);
  const baseMonthKey = getMonthKey(now, safeTz, startDay);
  // Qualify non-1st counter keys with `-d<day>` so switching billing start days never
  // collides with an earlier calendar-month (or different start-day) counter in Redis.
  const monthKey = startDay === 1 ? baseMonthKey : `${baseMonthKey}-d${startDay}`;
  const dayStartIso = getDayStartIsoInTz(now, safeTz);
  const monthStartIso = getMonthStartIsoInTz(now, safeTz, startDay);
  return {
    dayKey,
    monthKey,
    dayStartIso,
    monthStartIso,
  };
}

export interface BudgetCheckInput {
  user: User;
  requestedModel: string;
  estReserveMicroUsd: number;
  now?: Date;
  requestId?: string;
}

export interface BudgetReservationContext {
  user: User;
  now: Date;
  requestId?: string;
  reservedMicroUsd: number;
  requestedModel: string;
  servedModel: string;
  wasDowngraded: boolean;
  action: BudgetDecision;
  triggeredScope: EnforcementScope | null;
  highestPct: number;
  scopesBefore: ScopeCheckSnapshot[];
  alertsEmitted: BudgetAlertEvent[];
  usedRedis: boolean;
  rateLimitReason?: string | null;
  retryAfterSec?: number | null;
}

export interface LiveRedisSpendSnapshot {
  monthlyByUser: Map<string, number>;
  dailyByUser: Map<string, number>;
  monthlyByTeam: Map<string, number>;
  monthlyByBu: Map<string, number>;
  monthlyByOrg: Map<string, number>;
  inflightMonthlyByUser: Map<string, number>;
  inflightDailyByUser: Map<string, number>;
  inflightMonthlyByTeam: Map<string, number>;
  inflightMonthlyByBu: Map<string, number>;
  inflightMonthlyByOrg: Map<string, number>;
}

function emptyLiveRedisSnapshot(): LiveRedisSpendSnapshot {
  return {
    monthlyByUser: new Map(),
    dailyByUser: new Map(),
    monthlyByTeam: new Map(),
    monthlyByBu: new Map(),
    monthlyByOrg: new Map(),
    inflightMonthlyByUser: new Map(),
    inflightDailyByUser: new Map(),
    inflightMonthlyByTeam: new Map(),
    inflightMonthlyByBu: new Map(),
    inflightMonthlyByOrg: new Map(),
  };
}

export function parseRedisMicroUsd(raw: string | null | undefined): number {
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
}

/**
 * Formats a non-negative integer micro-USD value for Redis without scientific notation.
 */
function formatMicroUsdInteger(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  return Math.trunc(value).toFixed(0);
}

/**
 * Returns true only when a user/scope policy has neither a monthly cap nor a daily cap.
 * An explicit `$0/day` limit is a hard freeze, NOT uncapped.
 */
export function isPolicyEffectivelyUncapped(
  policy: Pick<BudgetPolicy, 'monthlyUncapped' | 'dailyUsdLimit'>,
): boolean {
  return (
    Boolean(policy.monthlyUncapped) &&
    (policy.dailyUsdLimit === null || policy.dailyUsdLimit === undefined)
  );
}

export const FALLBACK_LUA_SCRIPT = `-- Atomic Multi-Scope Hierarchical Budget Lua Script (Memorystore Redis 7.2)
-- All monetary units are integer micro-USD ($1.00 = 1,000,000 micro-USD).
--
-- O(1) In-Flight Reservation Tracking (GW-06):
--   Replaces unbounded ZREMRANGEBYSCORE + full-set ZSET scans with:
--     1. "<inflight_key>:inflight_sum" — O(1) running integer sum of active micro-USD reservations
--     2. "<inflight_key>:inflight_req" — Hash mapping request_id -> reserved_micro_usd
--     3. "<inflight_key>:inflight_exp" — ZSET mapping request_id -> expire_epoch_seconds
--   Each CHECK_AND_RESERVE prunes at most 100 expired entries via
--   ZRANGEBYSCORE <exp_key> -inf <now> LIMIT 0 100 and decrements inflight_sum
--   atomically. The live sum is mirrored to <inflight_key> as a string so
--   Control Plane MGET readouts observe exact inflight spend without WRONGTYPE
--   conflicts.
--
-- MODE = ARGV[1]: "CHECK_AND_RESERVE" or "SETTLE"
--
-- For CHECK_AND_RESERVE:
--   KEYS = 5 triples (15 keys total) for [user_daily, user_monthly, team_monthly, bu_monthly, org_monthly]:
--          (spend_key, inflight_key, policy_hash_key) per scope
--   ARGV[2] = estimated_reservation_micro_usd (integer)
--   ARGV[3] = now_epoch_seconds (integer)
--   ARGV[4] = alert_dedup_prefix (e.g. "agy:alerted")
--   ARGV[5..9] = scope labels ("user_daily", "user_monthly", "team_monthly", "bu_monthly", "org_monthly")
--   ARGV[10..14] = scope entity IDs + period suffix (e.g. "u123:2026-12-13")
--   ARGV[15] = optional request_id (UUID) for per-request reservation
--   ARGV[16] = optional reservation_ttl_seconds (default 3600 to match 60m SSE timeout)
--   ARGV[17] = optional est_tokens (integer) for O(1) per-minute TPM enforcement
--   ARGV[18] = optional default_user_max_parallel (integer, default 12; 0 disables default)
--
-- Skipped scopes (evaluation keys):
--   A scope whose spend_key is "" is skipped everywhere: no policy check, rate limit, reservation,
--   settlement or release. CHECK_AND_RESERVE and SETTLE must skip the same scopes for a request.
--
-- Fail-Closed Bootstrap Guard:
--   CHECK_AND_RESERVE requires \`agy:bootstrap:policies_ready == "1"\` AND existing
--   policy hashes for \`org_monthly\` and every active \`bu_monthly\`, \`team_monthly\`,
--   and \`user_monthly\` scope (each containing numeric \`limit_micro_usd >= 0\` or
--   \`monthly_uncapped\` equal to \`"1"\` / \`"true"\`). \`user_daily\` remains optional.
--   Missing keys return \`{ "BLOCK", scope, 100, "", "", "POLICIES_NOT_READY", 5 }\` -> HTTP 503.
--
-- Optional per-scope rate limit fields in policy hash \`agy:policy:<scope>:<id>\`:
--   - max_parallel_requests (positive int): O(1) HLEN check on \`<inflight_key>:inflight_req\`
--     (defaults to 12 on \`user_monthly\` when unset/empty; set "0" to explicitly disable)
--   - rpm_limit (positive int): O(1) minute bucket \`agy:rl:rpm:<scope>:<id>:<min>\` (EXPIRE 120)
--   - tpm_limit (positive int): O(1) minute bucket \`agy:rl:tpm:<scope>:<id>:<min>\` (EXPIRE 120)
--   Counters are incremented ONLY after all 5 scopes pass both rate-limit and budget checks.
--
-- Returns array (1-based Lua / 0-based Python & JS; existing indices [1..9] preserved):
--   Normal / Budget BLOCK: { action ("ALLOW"|"DOWNGRADE"|"BLOCK"), triggered_scope, max_pct_int, newly_crossed_alerts_csv, user_snap, "", 0, "", "", min_remaining_micro, min_remaining_scope }
--   With shadow decision:  { action, triggered_scope, max_pct_int, newly_crossed_alerts_csv, user_snap, "", 0, shadow_action, shadow_scope, min_remaining_micro, min_remaining_scope }
--   Rate-Limit / Inflight: { "BLOCK", triggered_scope, rl_pct, "", user_snap, reason, retry_after_sec, "", "", min_remaining_micro, min_remaining_scope }
--   NotReady (early exit): { "BLOCK", triggered_scope, 100, "", "", "POLICIES_NOT_READY", 5 }
--   min_remaining_micro ([10] / 0-based [9]): tightest post-reservation max(0, hard_stop - spend - inflight_after)
--     across all 5 active enforcing scopes formatted with string.format("%.0f", ...), or "-1" when all
--     active enforcing scopes are uncapped (or Pass 1 blocked before Pass 2).
--   min_remaining_scope ([11] / 0-based [10]): scope label owning min_remaining_micro, or "".

local MAX_PRUNE_PER_CALL = 100

-- Zero-based positions of the scopes in use. \`stride\` is the number of keys per scope.
local function active_scope_positions(stride)
  local positions = {}
  for i = 0, 4 do
    local k = KEYS[(i * stride) + 1]
    if k ~= nil and k ~= "" then
      table.insert(positions, i)
    end
  end
  return positions
end

local function derive_rl_scope_from_spend_key(spend_key)
  local prefix = "agy:spend:"
  if type(spend_key) ~= "string" or string.sub(spend_key, 1, #prefix) ~= prefix then
    return nil
  end
  local rest = string.sub(spend_key, #prefix + 1)
  local sep1 = string.find(rest, ":", 1, true)
  if not sep1 then
    return nil
  end
  local scope_label = string.sub(rest, 1, sep1 - 1)
  local tag = string.sub(rest, sep1 + 1)
  local entity_id = string.match(tag, "^(.*):[^:]+$") or tag
  local norm_scope = scope_label
  if norm_scope == "user_monthly" then
    norm_scope = "user"
  elseif norm_scope == "team_monthly" then
    norm_scope = "team"
  elseif norm_scope == "bu_monthly" then
    norm_scope = "bu"
  elseif norm_scope == "org_monthly" then
    norm_scope = "org"
  end
  return norm_scope .. ":" .. entity_id
end

local function is_monthly_uncapped(policy_key)
  local raw = redis.call("HGET", policy_key, "monthly_uncapped")
  if raw == false or raw == nil then
    return false
  end
  local norm = string.lower(tostring(raw))
  return norm == "1" or norm == "true"
end

local function policy_hash_has_budget_fields(policy_key)
  if type(policy_key) ~= "string" or policy_key == "" then
    return false
  end
  local field_count = tonumber(redis.call("HLEN", policy_key)) or 0
  if field_count == 0 then
    return false
  end
  if is_monthly_uncapped(policy_key) then
    return true
  end
  local raw_limit = redis.call("HGET", policy_key, "limit_micro_usd")
  if raw_limit == false or raw_limit == nil or raw_limit == "" then
    return false
  end
  local parsed = tonumber(raw_limit)
  return parsed ~= nil and parsed == parsed and parsed ~= math.huge and parsed >= 0
end

local function derive_rl_scope_id(policy_key, scope_label, scope_tag)
  local prefix = "agy:policy:"
  if type(policy_key) == "string" and string.sub(policy_key, 1, #prefix) == prefix then
    local rest = string.sub(policy_key, #prefix + 1)
    if string.find(rest, ":", 1, true) then
      return rest
    end
  end
  local tag_str = tostring(scope_tag or "")
  local entity_id = string.match(tag_str, "^(.*):[^:]+$") or tag_str
  local norm_scope = tostring(scope_label or "")
  if norm_scope == "user_monthly" then
    norm_scope = "user"
  elseif norm_scope == "team_monthly" then
    norm_scope = "team"
  elseif norm_scope == "bu_monthly" then
    norm_scope = "bu"
  elseif norm_scope == "org_monthly" then
    norm_scope = "org"
  end
  return norm_scope .. ":" .. entity_id
end

local function sync_inflight_mirror(inflight_key, sum_key, total_micro, key_ttl)
  if total_micro > 0 then
    local formatted = string.format("%.0f", math.floor(total_micro))
    local eff_ttl = math.floor(key_ttl)
    local sum_cur_ttl = tonumber(redis.call("TTL", sum_key)) or -2
    if sum_cur_ttl > eff_ttl then
      eff_ttl = sum_cur_ttl
    end
    local mirror_cur_ttl = tonumber(redis.call("TTL", inflight_key)) or -2
    if mirror_cur_ttl > eff_ttl then
      eff_ttl = mirror_cur_ttl
    end
    local ttl_str = string.format("%.0f", eff_ttl)
    redis.call("SET", sum_key, formatted, "EX", ttl_str)
    redis.call("SET", inflight_key, formatted, "EX", ttl_str)
  else
    redis.call("DEL", sum_key)
    redis.call("DEL", inflight_key)
  end
end

local function prune_and_get_inflight(inflight_key, now_sec, key_ttl)
  local sum_key = inflight_key .. ":inflight_sum"
  local req_key = inflight_key .. ":inflight_req"
  local exp_key = inflight_key .. ":inflight_exp"

  local current_sum = tonumber(redis.call("GET", sum_key)) or 0
  if current_sum < 0 then
    current_sum = 0
  end

  local had_expired = false
  if now_sec and now_sec > 0 then
    local expired = redis.call(
      "ZRANGEBYSCORE",
      exp_key,
      "-inf",
      string.format("%.0f", math.floor(now_sec)),
      "LIMIT",
      0,
      MAX_PRUNE_PER_CALL
    )
    if #expired > 0 then
      had_expired = true
      local expired_total = 0
      for _, req_id in ipairs(expired) do
        local amt = tonumber(redis.call("HGET", req_key, req_id)) or 0
        redis.call("HDEL", req_key, req_id)
        redis.call("ZREM", exp_key, req_id)
        expired_total = expired_total + amt
      end
      if expired_total > 0 then
        current_sum = current_sum - expired_total
        if current_sum < 0 then
          current_sum = 0
        end
      end
      if redis.call("ZCARD", exp_key) == 0 then
        current_sum = 0
        redis.call("DEL", req_key, exp_key)
      end
    end
  end

  if current_sum > 0 or had_expired then
    sync_inflight_mirror(inflight_key, sum_key, current_sum, key_ttl)
  end
  return current_sum
end

local function sum_active_topups(policy_key, now_sec)
  local grants_json = redis.call("HGET", policy_key, "active_topups_json")
  if grants_json and grants_json ~= "" and grants_json ~= "[]" then
    local ok, grants = pcall(cjson.decode, grants_json)
    if ok and type(grants) == "table" then
      local total = 0
      for _, g in ipairs(grants) do
        if type(g) == "table" then
          local amt = tonumber(g["amount_micro_usd"]) or 0
          local exp = tonumber(g["expires_epoch"]) or 0
          if amt > 0 and (exp == 0 or now_sec == 0 or now_sec < exp) then
            total = total + amt
          end
        end
      end
      return total
    end
  end
  local topup_val = tonumber(redis.call("HGET", policy_key, "topup_micro_usd")) or 0
  local topup_exp = tonumber(redis.call("HGET", policy_key, "topup_expires_epoch")) or 0
  if topup_exp > 0 and now_sec > topup_exp then
    return 0
  end
  return topup_val
end

local mode = ARGV[1]

if mode == "CHECK_AND_RESERVE" then
  -- Fail-closed bootstrap & policy existence guard:
  -- Prevents silent unlimited ALLOW after a Memorystore Redis flush/restart.
  local policies_ready = redis.call("GET", "agy:bootstrap:policies_ready")
  if policies_ready ~= "1" then
    return { "BLOCK", "redis_bootstrap", 100, "", "", "POLICIES_NOT_READY", 5 }
  end
  local user_spend_key = KEYS[4]
  local user_policy_key = KEYS[6]
  local team_spend_key = KEYS[7]
  local team_policy_key = KEYS[9]
  local bu_spend_key = KEYS[10]
  local bu_policy_key = KEYS[12]
  local org_policy_key = KEYS[15]
  if not policy_hash_has_budget_fields(org_policy_key) then
    return { "BLOCK", ARGV[9] or "org_monthly", 100, "", "", "POLICIES_NOT_READY", 5 }
  end
  if bu_spend_key ~= nil and bu_spend_key ~= "" and not policy_hash_has_budget_fields(bu_policy_key) then
    return { "BLOCK", ARGV[8] or "bu_monthly", 100, "", "", "POLICIES_NOT_READY", 5 }
  end
  if team_spend_key ~= nil and team_spend_key ~= "" and not policy_hash_has_budget_fields(team_policy_key) then
    return { "BLOCK", ARGV[7] or "team_monthly", 100, "", "", "POLICIES_NOT_READY", 5 }
  end
  if user_spend_key ~= nil and user_spend_key ~= "" and not policy_hash_has_budget_fields(user_policy_key) then
    return { "BLOCK", ARGV[6] or "user_monthly", 100, "", "", "POLICIES_NOT_READY", 5 }
  end

  local active_scopes = active_scope_positions(3)
  local est_micro = tonumber(ARGV[2]) or 0
  if est_micro ~= est_micro or est_micro == math.huge or est_micro < 0 then
    est_micro = 0
  end
  est_micro = math.floor(est_micro)
  local now_sec = tonumber(ARGV[3]) or 0
  local alert_prefix = ARGV[4]
  local request_id = ARGV[15] or ""
  local reservation_ttl = tonumber(ARGV[16]) or 3600
  if reservation_ttl ~= reservation_ttl or reservation_ttl < 60 then
    reservation_ttl = 60
  end
  reservation_ttl = math.floor(reservation_ttl)
  local key_ttl = reservation_ttl + 300
  local key_ttl_str = string.format("%.0f", key_ttl)
  local est_tokens = tonumber(ARGV[17]) or 0
  if est_tokens ~= est_tokens or est_tokens == math.huge or est_tokens < 0 then
    est_tokens = 0
  end
  est_tokens = math.floor(est_tokens)
  local default_user_parallel = tonumber(ARGV[18])
  if default_user_parallel == nil then
    default_user_parallel = 12
  end

  local minute_bucket = math.floor(now_sec / 60)
  local minute_str = string.format("%.0f", minute_bucket)
  local seconds_to_next_min = 60 - (now_sec % 60)
  if seconds_to_next_min < 1 then
    seconds_to_next_min = 1
  end

  local action = "ALLOW"
  local triggered_scope = ""
  local highest_pct = 0
  local shadow_action = ""
  local shadow_scope = ""
  local new_alerts = {}
  local pending_alerts = {}
  local pruned_scopes = {}
  local rate_limit_reason = ""
  local retry_after = 0
  local inflight_block_scope = ""
  local any_concurrency_limit = false
  local rpm_keys_to_inc = {}
  local rpm_keys_seen = {}
  local tpm_keys_to_inc = {}
  local tpm_keys_seen = {}
  local scope_remaining_before = {}
  local scope_labels_by_idx = {}
  local scope_committed_delta = {}

  -- Pass 1: O(1) Concurrency, RPM, and TPM checks across all 5 scopes.
  -- Evaluated before budget alert dedup keys or counter increments so blocked requests
  -- never mutate minute buckets or emit spurious budget alerts.
  for _, i in ipairs(active_scopes) do
    local base = i * 3
    local inflight_key = KEYS[base + 2]
    local policy_key = KEYS[base + 3]
    local scope_label = ARGV[5 + i]
    local scope_tag = ARGV[10 + i]

    local raw_max_parallel = redis.call("HGET", policy_key, "max_parallel_requests")
    local max_parallel = tonumber(raw_max_parallel)
    if scope_label == "user_monthly" and (raw_max_parallel == false or raw_max_parallel == "") then
      if default_user_parallel > 0 then
        max_parallel = default_user_parallel
      end
    end
    if max_parallel and max_parallel > 0 then
      any_concurrency_limit = true
      if not pruned_scopes[i] then
        prune_and_get_inflight(inflight_key, now_sec, key_ttl)
        pruned_scopes[i] = true
      end
      local req_key = inflight_key .. ":inflight_req"
      local active_parallel = tonumber(redis.call("HLEN", req_key)) or 0
      if active_parallel >= max_parallel then
        action = "BLOCK"
        triggered_scope = scope_label
        rate_limit_reason = "RATE_LIMIT_CONCURRENCY"
        retry_after = 5
        break
      end
    end

    local rpm_limit = tonumber(redis.call("HGET", policy_key, "rpm_limit"))
    local tpm_limit = tonumber(redis.call("HGET", policy_key, "tpm_limit"))
    if (rpm_limit and rpm_limit > 0) or (tpm_limit and tpm_limit > 0) then
      local rl_scope_id = derive_rl_scope_id(policy_key, scope_label, scope_tag)

      if rpm_limit and rpm_limit > 0 then
        local rpm_key = "agy:rl:rpm:" .. rl_scope_id .. ":" .. minute_str
        local cur_rpm = tonumber(redis.call("GET", rpm_key)) or 0
        if cur_rpm >= rpm_limit then
          action = "BLOCK"
          triggered_scope = scope_label
          rate_limit_reason = "RATE_LIMIT_RPM"
          retry_after = seconds_to_next_min
          break
        end
        if not rpm_keys_seen[rpm_key] then
          rpm_keys_seen[rpm_key] = true
          table.insert(rpm_keys_to_inc, rpm_key)
        end
      end

      if tpm_limit and tpm_limit > 0 then
        local tpm_key = "agy:rl:tpm:" .. rl_scope_id .. ":" .. minute_str
        local cur_tpm = tonumber(redis.call("GET", tpm_key)) or 0
        if (est_tokens > 0 and (cur_tpm + est_tokens) > tpm_limit) or (est_tokens == 0 and cur_tpm >= tpm_limit) then
          action = "BLOCK"
          triggered_scope = scope_label
          rate_limit_reason = "RATE_LIMIT_TPM"
          retry_after = seconds_to_next_min
          break
        end
        if est_tokens > 0 and not tpm_keys_seen[tpm_key] then
          tpm_keys_seen[tpm_key] = true
          table.insert(tpm_keys_to_inc, tpm_key)
        end
      end
    end
  end

  -- Pass 2: Hierarchical 5-scope USD budget evaluation (skipped if Pass 1 blocked)
  if action ~= "BLOCK" then
    for _, i in ipairs(active_scopes) do
      local base = i * 3
      local spend_key = KEYS[base + 1]
      local inflight_key = KEYS[base + 2]
      local policy_key = KEYS[base + 3]
      local scope_label = ARGV[5 + i]
      local scope_tag = ARGV[10 + i]

      local raw_limit = redis.call("HGET", policy_key, "limit_micro_usd")
      local uncapped = is_monthly_uncapped(policy_key)
      local limit_val = tonumber(raw_limit)
      -- Skip scope when no policy row exists (raw_limit == false) or explicitly marked uncapped ("1"/"true").
      -- Explicit limit_micro_usd == 0 (when not uncapped) enforces a $0 Hard-Stop freeze.
      if limit_val and limit_val == limit_val and limit_val >= 0 and not uncapped then
        local topup_val = sum_active_topups(policy_key, now_sec)
        local effective_limit = limit_val + topup_val

        local alert1_pct = tonumber(redis.call("HGET", policy_key, "alert1_pct")) or 70
        local alert2_pct = tonumber(redis.call("HGET", policy_key, "alert2_pct")) or 85
        local downgrade_pct = tonumber(redis.call("HGET", policy_key, "downgrade_pct")) or 90
        local hard_stop_pct = tonumber(redis.call("HGET", policy_key, "hard_stop_pct")) or 100

        local raw_enf = redis.call("HGET", policy_key, "enforcement_mode")
        local enf_mode = (raw_enf and string.lower(tostring(raw_enf)) == "shadow") and "shadow" or "enforce"

        local spend = tonumber(redis.call("GET", spend_key)) or 0
        local inflight = 0
        if pruned_scopes[i] then
          inflight = tonumber(redis.call("GET", inflight_key .. ":inflight_sum")) or 0
        else
          inflight = prune_and_get_inflight(inflight_key, now_sec, key_ttl)
          pruned_scopes[i] = true
        end
        local projected = spend + inflight + est_micro
        local settled_pct = math.max(100, hard_stop_pct)
        if effective_limit > 0 then
          settled_pct = math.floor((spend * 100) / effective_limit)
        end

        if settled_pct > highest_pct then
          highest_pct = settled_pct
        end

        -- Defer threshold alert dedup writes until after the 5-scope loop completes
        -- so blocked requests never write dedup keys for lower uncommitted scopes.
        -- Thresholds, downgrade, and exhausted blocks are driven strictly by settled spend
        -- (not held in-flight reservations), and the dedup key embeds effective_limit so
        -- raising or topping up a budget starts a fresh set of warnings.
        local eff_limit_str = string.format("%.0f", math.floor(effective_limit))
        local settled_pct_str = string.format("%.0f", math.floor(settled_pct))
        local thresholds = { alert1_pct, alert2_pct, downgrade_pct, hard_stop_pct }
        for _, th in ipairs(thresholds) do
          if settled_pct >= th then
            local th_str = string.format("%.0f", math.floor(th))
            table.insert(pending_alerts, {
              scope_label = scope_label,
              dedup_key = alert_prefix .. ":" .. scope_label .. ":" .. scope_tag .. ":" .. eff_limit_str .. ":" .. th_str,
              entry = scope_label .. ":" .. th_str .. ":" .. settled_pct_str,
              is_hard_stop = (th == hard_stop_pct),
            })
          end
        end

        local is_settled_exhausted = (effective_limit <= 0) or (settled_pct >= hard_stop_pct)
        local hard_stop_micro = (hard_stop_pct == 100) and effective_limit or math.floor((effective_limit * hard_stop_pct) / 100)
        if enf_mode ~= "shadow" then
          local rem_before = hard_stop_micro - spend - inflight
          if is_settled_exhausted or rem_before < 0 then
            rem_before = 0
          end
          scope_remaining_before[i] = rem_before
          scope_labels_by_idx[i] = scope_label
        end
        local is_over_hard_stop = (not is_settled_exhausted) and (projected > hard_stop_micro)
        -- Only return BUDGET_RESERVED_IN_FLIGHT when active in-flight holds are what prevent
        -- this call from fitting; otherwise (inflight == 0 or spend + est > hard_stop) retrying
        -- in a few seconds will not help, so block as BUDGET_EXCEEDED.
        local is_inflight_blocked = is_over_hard_stop and (inflight > 0) and ((spend + est_micro) <= hard_stop_micro)

        if is_settled_exhausted or (is_over_hard_stop and (not is_inflight_blocked)) then
          if enf_mode == "shadow" then
            if shadow_action ~= "SHADOW_BLOCK" then
              shadow_action = "SHADOW_BLOCK"
              shadow_scope = scope_label
            end
          else
            action = "BLOCK"
            triggered_scope = scope_label
            break
          end
        elseif is_inflight_blocked and enf_mode ~= "shadow" then
          -- Admission control still prevents parallel overspend, but record a transient
          -- in-flight hold block without breaking early so any truly exhausted broader
          -- scope still takes precedence with BUDGET_EXCEEDED.
          if inflight_block_scope == "" then
            inflight_block_scope = scope_label
          end
        elseif settled_pct >= downgrade_pct then
          if enf_mode == "shadow" then
            if shadow_action == "" then
              shadow_action = "SHADOW_DOWNGRADE"
              shadow_scope = scope_label
            end
          elseif action == "ALLOW" then
            action = "DOWNGRADE"
            triggered_scope = scope_label
          end
        end
      end
    end
    if action ~= "BLOCK" and inflight_block_scope ~= "" then
      action = "BLOCK"
      triggered_scope = inflight_block_scope
      rate_limit_reason = "BUDGET_RESERVED_IN_FLIGHT"
      retry_after = 5
    end
  end

  -- Deferred alert dedup emission:
  --   - When committed (action ~= "BLOCK"): emit all newly crossed thresholds across evaluated scopes.
  --   - When blocked by budget (action == "BLOCK"): emit ONLY the triggering scope's hard-stop alert,
  --     never mutating 45-day dedup keys for lower uncommitted scopes.
  if rate_limit_reason == "" and #pending_alerts > 0 then
    for _, item in ipairs(pending_alerts) do
      local should_emit = (action ~= "BLOCK") or (item.scope_label == triggered_scope and item.is_hard_stop)
      if should_emit then
        if redis.call("SET", item.dedup_key, "1", "NX", "EX", 3888000) then
          table.insert(new_alerts, item.entry)
        end
      end
    end
  end

  -- Commit phase: reserve inflight and increment RPM/TPM buckets ONLY when ALL 5 scopes pass
  if action ~= "BLOCK" then
    if est_micro > 0 or any_concurrency_limit then
      local expires_at = now_sec + reservation_ttl
      for _, i in ipairs(active_scopes) do
        local inflight_key = KEYS[(i * 3) + 2]
        local sum_key = inflight_key .. ":inflight_sum"
        local req_key = inflight_key .. ":inflight_req"
        local exp_key = inflight_key .. ":inflight_exp"

        local base_sum = 0
        if not pruned_scopes[i] then
          base_sum = prune_and_get_inflight(inflight_key, now_sec, key_ttl)
          pruned_scopes[i] = true
        else
          base_sum = tonumber(redis.call("GET", sum_key)) or 0
        end

        local req_member = request_id
        if req_member == "" then
          local seq_key = inflight_key .. ":anon_seq"
          local seq = redis.call("INCR", seq_key)
          local seq_ttl = tonumber(redis.call("TTL", seq_key)) or -2
          if seq_ttl < key_ttl then
            redis.call("EXPIRE", seq_key, key_ttl_str)
          end
          req_member = "anon:" .. string.format("%.0f", math.floor(now_sec)) .. ":" .. string.format("%.0f", math.floor(seq))
        end

        local prev_amt = tonumber(redis.call("HGET", req_key, req_member)) or 0
        local delta = est_micro - prev_amt
        scope_committed_delta[i] = delta

        redis.call("HSET", req_key, req_member, string.format("%.0f", est_micro))
        redis.call("ZADD", exp_key, string.format("%.0f", math.floor(expires_at)), req_member)

        local req_ttl = tonumber(redis.call("TTL", req_key)) or -2
        if req_ttl < key_ttl then
          redis.call("EXPIRE", req_key, key_ttl_str)
        end
        local exp_ttl = tonumber(redis.call("TTL", exp_key)) or -2
        if exp_ttl < key_ttl then
          redis.call("EXPIRE", exp_key, key_ttl_str)
        end

        local new_sum = base_sum + delta
        if new_sum < 0 then
          new_sum = 0
        end
        sync_inflight_mirror(inflight_key, sum_key, new_sum, key_ttl)
      end
    end

    for _, rpm_key in ipairs(rpm_keys_to_inc) do
      redis.call("INCR", rpm_key)
      redis.call("EXPIRE", rpm_key, 120)
    end
    for _, tpm_key in ipairs(tpm_keys_to_inc) do
      redis.call("INCRBY", tpm_key, string.format("%.0f", est_tokens))
      redis.call("EXPIRE", tpm_key, 120)
    end
  end

  local min_remaining_micro = nil
  local min_remaining_scope = ""
  for _, i in ipairs(active_scopes) do
    local rem_before = scope_remaining_before[i]
    if rem_before ~= nil then
      local rem_after = rem_before
      if action ~= "BLOCK" then
        rem_after = rem_before - (scope_committed_delta[i] or 0)
      end
      if rem_after < 0 then
        rem_after = 0
      end
      if min_remaining_micro == nil or rem_after < min_remaining_micro then
        min_remaining_micro = rem_after
        min_remaining_scope = scope_labels_by_idx[i] or ""
      end
    end
  end
  local min_rem_str = "-1"
  if min_remaining_micro ~= nil then
    min_rem_str = string.format("%.0f", math.floor(min_remaining_micro))
  end

  local user_snap = ""
  if KEYS[1] ~= nil and KEYS[1] ~= "" and KEYS[4] ~= nil and KEYS[4] ~= "" then
    local function read_user_scope_snapshot(spend_key, inflight_key, policy_key, idx)
      local spend_m = tonumber(redis.call("GET", spend_key)) or 0
      local inflight_m = 0
      if pruned_scopes[idx] or (action ~= "BLOCK" and (est_micro > 0 or any_concurrency_limit)) then
        inflight_m = tonumber(redis.call("GET", inflight_key)) or 0
      else
        inflight_m = prune_and_get_inflight(inflight_key, now_sec, key_ttl)
        pruned_scopes[idx] = true
      end
      local raw_lim = redis.call("HGET", policy_key, "limit_micro_usd")
      local uncapped = is_monthly_uncapped(policy_key)
      local lim_val = tonumber(raw_lim)
      local eff_lim = -1
      if uncapped then
        eff_lim = -1
      elseif lim_val and lim_val == lim_val and lim_val >= 0 then
        eff_lim = lim_val + sum_active_topups(policy_key, now_sec)
      end
      local total_m = spend_m + inflight_m
      if action == "BLOCK" and rate_limit_reason == "" and triggered_scope == ARGV[5 + idx] and eff_lim > 0 then
        total_m = spend_m
      end
      return total_m, eff_lim, (uncapped and 1 or 0)
    end
    local ud_spend, ud_limit, ud_uncapped = read_user_scope_snapshot(KEYS[1], KEYS[2], KEYS[3], 0)
    local um_spend, um_limit, um_uncapped = read_user_scope_snapshot(KEYS[4], KEYS[5], KEYS[6], 1)
    user_snap = table.concat({
      string.format("%.0f", math.floor(um_spend)),
      string.format("%.0f", math.floor(um_limit)),
      tostring(um_uncapped),
      string.format("%.0f", math.floor(ud_spend)),
      string.format("%.0f", math.floor(ud_limit)),
      tostring(ud_uncapped),
    }, "|")
  end

  if rate_limit_reason ~= "" then
    local rl_pct = (rate_limit_reason == "BUDGET_RESERVED_IN_FLIGHT") and highest_pct or 100
    return { "BLOCK", triggered_scope, rl_pct, "", user_snap, rate_limit_reason, retry_after, "", "", min_rem_str, min_remaining_scope }
  end
  if shadow_action ~= "" then
    return { action, triggered_scope, highest_pct, table.concat(new_alerts, ","), user_snap, "", 0, shadow_action, shadow_scope, min_rem_str, min_remaining_scope }
  end
  return { action, triggered_scope, highest_pct, table.concat(new_alerts, ","), user_snap, "", 0, "", "", min_rem_str, min_remaining_scope }

elseif mode == "SETTLE" then
  -- KEYS = 5 pairs (10 keys): (spend_key, inflight_key) per scope
  -- ARGV[2] = reserved_micro_usd to release
  -- ARGV[3] = actual_cost_micro_usd to charge
  -- ARGV[4..8] = TTL seconds per spend key (172800 for daily, 3888000 for monthly)
  -- ARGV[9] = optional request_id matching CHECK_AND_RESERVE entry
  -- ARGV[10] = optional inflight key_ttl seconds (default 3900; pass reservation_ttl + 300)
  -- ARGV[11] = optional positive tpm_delta_tokens (actual_tokens - reserved_est_tokens)
  -- ARGV[12] = optional minute_bucket string matching CHECK_AND_RESERVE TPM bucket
  local reserved = tonumber(ARGV[2]) or 0
  if reserved ~= reserved or reserved == math.huge or reserved < 0 then
    reserved = 0
  end
  reserved = math.floor(reserved)
  local actual = tonumber(ARGV[3]) or 0
  if actual ~= actual or actual == math.huge or actual < 0 then
    actual = 0
  end
  actual = math.floor(actual)
  local request_id = ARGV[9] or ""
  local key_ttl = tonumber(ARGV[10]) or 3900
  if key_ttl ~= key_ttl or key_ttl < 60 then
    key_ttl = 60
  end
  key_ttl = math.floor(key_ttl)
  local tpm_delta = tonumber(ARGV[11]) or 0
  if tpm_delta ~= tpm_delta or tpm_delta == math.huge or tpm_delta < 0 then
    tpm_delta = 0
  end
  tpm_delta = math.floor(tpm_delta)
  local tpm_minute_str = tostring(ARGV[12] or "")
  local reconciled_tpm_seen = {}

  -- Once-only settlement guard: prevents double-charging spend or TPM when a Redis
  -- reply is lost and the client or background retry replays SETTLE for the same request.
  -- In-flight holds are still released idempotently below even when already_settled is true.
  local already_settled = false
  if request_id ~= "" then
    local settled_key = "agy:settled:" .. request_id
    if not redis.call("SET", settled_key, "1", "NX", "EX", 86400) then
      already_settled = true
    end
  end

  for _, i in ipairs(active_scope_positions(2)) do
    local spend_key = KEYS[(i * 2) + 1]
    local inflight_key = KEYS[(i * 2) + 2]
    local sum_key = inflight_key .. ":inflight_sum"
    local req_key = inflight_key .. ":inflight_req"
    local exp_key = inflight_key .. ":inflight_exp"
    local ttl = tonumber(ARGV[4 + i]) or 3888000

    if not already_settled then
      if actual > 0 then
        redis.call("INCRBY", spend_key, string.format("%.0f", actual))
        redis.call("EXPIRE", spend_key, string.format("%.0f", math.floor(ttl)))
      end
      if tpm_delta > 0 and tpm_minute_str ~= "" then
        local rl_scope_id = derive_rl_scope_from_spend_key(spend_key)
        if rl_scope_id and not reconciled_tpm_seen[rl_scope_id] then
          reconciled_tpm_seen[rl_scope_id] = true
          local tpm_key = "agy:rl:tpm:" .. rl_scope_id .. ":" .. tpm_minute_str
          local tpm_pol_limit = tonumber(redis.call("HGET", "agy:policy:" .. rl_scope_id, "tpm_limit")) or 0
          if tpm_pol_limit > 0 or redis.call("GET", tpm_key) ~= false then
            redis.call("INCRBY", tpm_key, string.format("%.0f", tpm_delta))
            redis.call("EXPIRE", tpm_key, 120)
          end
        end
      end
    end
    if reserved > 0 or request_id ~= "" then
      local current_sum = tonumber(redis.call("GET", sum_key)) or 0
      local released = 0

      if request_id ~= "" then
        local stored = tonumber(redis.call("HGET", req_key, request_id))
        if stored then
          released = stored
          redis.call("HDEL", req_key, request_id)
          redis.call("ZREM", exp_key, request_id)
        end
      else
        -- Backward-compatible bounded O(1) release for callers omitting request_id
        local candidates = redis.call("ZRANGEBYSCORE", exp_key, "-inf", "+inf", "LIMIT", 0, 10)
        local matched_anon = false
        for _, member in ipairs(candidates) do
          if string.sub(member, 1, 5) == "anon:" then
            local amt = tonumber(redis.call("HGET", req_key, member)) or 0
            if amt == reserved then
              redis.call("HDEL", req_key, member)
              redis.call("ZREM", exp_key, member)
              released = amt
              matched_anon = true
              break
            end
          end
        end
        if not matched_anon then
          released = reserved
        end
      end

      local remaining_inflight = current_sum - released
      if remaining_inflight < 0 then
        remaining_inflight = 0
      end

      if redis.call("HLEN", req_key) == 0 and redis.call("ZCARD", exp_key) == 0 then
        remaining_inflight = 0
        redis.call("DEL", req_key, exp_key)
      end

      sync_inflight_mirror(inflight_key, sum_key, remaining_inflight, key_ttl)
    end
  end

  return { "OK" }
end

return { "ERR_UNKNOWN_MODE" }
`;

interface ScopeDescriptor {
  scope: EnforcementScope;
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  period: string;
  sinceIso: string;
  policy: BudgetPolicy | null;
  isUncapped: boolean;
  limitUsd: number;
  limitMicroUsd: number;
}

export function buildRedisOptions(
  config: Pick<AppConfig, 'redisCaCert' | 'redisSsl'>,
): RedisOptions {
  const options: RedisOptions = {
    maxRetriesPerRequest: 2,
    connectTimeout: 3_000,
    commandTimeout: 3_000,
    lazyConnect: true,
  };
  if (config.redisCaCert || config.redisSsl) {
    options.tls = config.redisCaCert
      ? { ca: [config.redisCaCert], rejectUnauthorized: true }
      : {};
  }
  return options;
}

export const REDIS_PIPELINE_CHUNK_SIZE = 500;
export const DAILY_SPEND_TTL_SECONDS = 172_800;
export const MONTHLY_SPEND_TTL_SECONDS = 3_888_000;

export const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export const SET_SPEND_IF_HIGHER_LUA = `
local cur = tonumber(redis.call('GET', KEYS[1]) or '0') or 0
local next = tonumber(ARGV[1]) or 0
if next > cur then
  redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]))
  return 1
end
return 0
`;

/** Optional durable usage warehouse (e.g., BigQueryTelemetryService) used to rebuild Redis spend on cold start. */
export interface BudgetUsageWarehouse {
  readonly isFinOpsEnabled: boolean;
  getScopeSpendSummary(params: {
    monthStartIso: string;
    dayStartIso: string;
  }): Promise<ScopeSpendRollup>;
}

/**
 * Atomic 5-Scope Micro-USD Hierarchical Budget Engine.
 * Evaluates: `user_daily` -> `user_monthly` -> `team_monthly` -> `bu_monthly` -> `org_monthly`.
 * - Production GCP / Docker mode (`REDIS_URL` set): executes `gateway/redis_budget.lua` via `ioredis`,
 *   auto-reloads Lua + re-syncs all `agy:policy:*` hashes and warms spend counters on reconnect,
 *   and merges live Redis spend written by LiteLLM `callbacks.py` into Control Plane readouts.
 * - Local Dev / Test mode: serialized atomic in-process inflight reservations + SQLite ledger.
 */
/**
 * Computes active top-up grants applicable to `user_daily`, honoring each grant's full
 * approved `durationDays` (`expiresAt`) so multi-day personal daily boosts (e.g. +$25/day
 * for 3 or 7 days) apply consistently every day until `expiresAt` in both Redis and UI.
 */
export function computeDailyActiveTopup(
  policy: BudgetPolicy,
  nowMs: number,
): {
  sumUsd: number;
  maxExpiresEpoch: number;
  grants: Array<{ amount_micro_usd: number; expires_epoch: number }>;
} {
  const rawGrants = policy.activeTopupGrants ?? [];

  if (rawGrants.length > 0) {
    const dailyGrants: Array<{ amount_micro_usd: number; expires_epoch: number }> = [];
    let sumUsd = 0;
    let maxExpSec = 0;
    for (const g of rawGrants) {
      if (!g || g.amountUsd <= 0) continue;
      if (g.targetPeriod === 'monthly') continue;
      const grantExpMs = Date.parse(g.expiresAt);
      if (!Number.isFinite(grantExpMs) || grantExpMs <= nowMs) continue;
      const expSec = Math.floor(grantExpMs / 1000);
      dailyGrants.push({
        amount_micro_usd: usdToMicroUsd(g.amountUsd),
        expires_epoch: expSec,
      });
      sumUsd += g.amountUsd;
      if (expSec > maxExpSec) maxExpSec = expSec;
    }
    return {
      sumUsd: Number(sumUsd.toFixed(6)),
      maxExpiresEpoch: maxExpSec,
      grants: dailyGrants,
    };
  }

  const legacySum = computeActiveTopupUsd(policy, new Date(nowMs));
  if (legacySum <= 0 || !policy.tempTopupExpiresAt) {
    return { sumUsd: 0, maxExpiresEpoch: 0, grants: [] };
  }
  const legacyExpMs = Date.parse(policy.tempTopupExpiresAt);
  if (!Number.isFinite(legacyExpMs) || legacyExpMs <= nowMs) {
    return { sumUsd: 0, maxExpiresEpoch: 0, grants: [] };
  }
  const expSec = Math.floor(legacyExpMs / 1000);
  return {
    sumUsd: legacySum,
    maxExpiresEpoch: expSec,
    grants: [{ amount_micro_usd: usdToMicroUsd(legacySum), expires_epoch: expSec }],
  };
}

export class BudgetEngine {
  private redis: Redis | null = null;
  private luaSha: string | null = null;
  private readonly luaSource: string;
  private readonly localInflight = new Map<string, number>();
  private readonly localDpopJtis = new Map<string, number>();
  private readonly localRevokedDevices = new Map<string, number>();
  private readonly localRevokedServiceAccounts = new Map<string, number>();
  private readonly localRevokedUsers = new Map<string, number>();
  private cachedBrokerJwks: BrokerJwks | null = null;
  private lastBrokerJwksEnsureAt = 0;
  private lockChain: Promise<void> = Promise.resolve();
  private _redisConnected = false;
  private _policiesSynced = false;
  private _spendWarmFailed = false;
  private _lastRedisError: string | null = null;
  private _resyncInFlight: Promise<void> | null = null;
  private _billingCyclePromoteInFlight: Promise<number> | null = null;
  private lastOrgTimeZone = 'UTC';
  private modelArmorTemplateUpdatedAt: string | null = null;
  private _modelArmorTemplateUpdatedAtSynced = true;

  constructor(
    private readonly repo: ControlPlaneRepository,
    private readonly config: AppConfig,
    private readonly injectedRedis?: Redis,
    private readonly usageWarehouse?: BudgetUsageWarehouse | null,
  ) {
    if (config.luaScriptPath && fs.existsSync(config.luaScriptPath)) {
      this.luaSource = fs.readFileSync(config.luaScriptPath, 'utf8');
    } else {
      this.luaSource = FALLBACK_LUA_SCRIPT;
    }
  }

  public get mode(): 'redis' | 'local' {
    return this.config.redisUrl || this.injectedRedis ? 'redis' : 'local';
  }

  public get redisConnected(): boolean {
    return this._redisConnected;
  }

  public get policiesSynced(): boolean {
    return this.mode === 'redis' ? this._policiesSynced : true;
  }

  public get lastRedisError(): string | null {
    return this._lastRedisError;
  }

  /**
   * Returns the shared ioredis client when connected (for health checks and background job locks),
   * avoiding per-request TCP/TLS connection churn.
   */
  public getSharedRedisClient(): Redis | null {
    return this.redis && this._redisConnected ? this.redis : null;
  }

  /**
   * Acquires a Redis distributed lock (`SET agy:lock:<jobName> <token> NX EX <ttlSeconds>`).
   * In single-node/local mode without Redis, returns `{ acquired: true, token: null }` (graceful no-op).
   */
  public async acquireDistributedLock(
    jobName: string,
    ttlSeconds = 300,
    options?: { failClosed?: boolean },
  ): Promise<{ acquired: boolean; token: string | null }> {
    if (!this.redis) {
      return { acquired: true, token: null };
    }
    const safeJob = jobName.replace(/[^a-zA-Z0-9_:-]/g, '_');
    const key = `agy:lock:${safeJob}`;
    const token = `${process.pid}-${crypto.randomUUID()}`;
    const ttl = Math.max(10, Math.floor(ttlSeconds));
    try {
      const res = await this.redis.set(key, token, 'EX', ttl, 'NX');
      return { acquired: res === 'OK', token: res === 'OK' ? token : null };
    } catch (err) {
      if (options?.failClosed) {
        console.warn(
          `[BudgetEngine] Failed to acquire distributed lock '${key}' (fail-closed):`,
          err instanceof Error ? err.message : String(err),
        );
        return { acquired: false, token: null };
      }
      console.warn(
        `[BudgetEngine] Failed to acquire distributed lock '${key}' (failing open to local execution):`,
        err instanceof Error ? err.message : String(err),
      );
      return { acquired: true, token: null };
    }
  }

  /** Releases a previously acquired Redis distributed lock only if the token still matches. */
  public async releaseDistributedLock(jobName: string, token: string | null): Promise<void> {
    if (!this.redis || !token) return;
    const safeJob = jobName.replace(/[^a-zA-Z0-9_:-]/g, '_');
    const key = `agy:lock:${safeJob}`;
    try {
      if (typeof this.redis.eval === 'function') {
        await this.redis.eval(RELEASE_LOCK_LUA, 1, key, token);
      } else {
        const current = await this.redis.get(key);
        if (current === token) {
          await this.redis.del(key);
        }
      }
    } catch (err) {
      console.warn(
        `[BudgetEngine] Non-fatal error releasing distributed lock '${key}':`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private async runChunkedPipeline<T>(
    items: readonly T[],
    enqueue: (pipe: ReturnType<Redis['pipeline']>, item: T) => number,
    errorContext: string,
    maxOpsPerPipeline = REDIS_PIPELINE_CHUNK_SIZE,
  ): Promise<void> {
    if (!this.redis || items.length === 0) return;
    const limit = Math.max(1, Math.floor(maxOpsPerPipeline));
    let pipe = this.redis.pipeline();
    let ops = 0;

    const flush = async (): Promise<void> => {
      if (ops === 0) return;
      const results = await pipe.exec();
      if (!results) {
        throw new Error(`Redis pipeline returned null while ${errorContext}`);
      }
      for (const [cmdErr] of results) {
        if (cmdErr) throw cmdErr;
      }
      pipe = this.redis!.pipeline();
      ops = 0;
    };

    for (const item of items) {
      const added = enqueue(pipe, item);
      ops += added;
      if (ops >= limit) {
        await flush();
      }
    }
    await flush();
  }

  public async init(): Promise<void> {
    if (this.injectedRedis) {
      this.redis = this.injectedRedis;
      this._redisConnected = true;
      this._policiesSynced = true;
      await this.syncAllModelsToRedis().catch(() => {});
      await this.syncOpsSettingsToRedis().catch(() => {});
      await this.syncAllUserIdentitiesToRedis().catch(() => {});
      await this.syncRecentlyRevokedDevicesToRedisInternal().catch(() => {});
      await this.syncRevokedServiceAccountsToRedisInternal().catch(() => {});
      return;
    }

    if (!this.config.redisUrl) {
      this._policiesSynced = true;
      return;
    }

    const client = new Redis(this.config.redisUrl, buildRedisOptions(this.config));
    this.redis = client;

    // Always attach an 'error' listener immediately so socket/TLS/AUTH errors never crash Node.js
    client.on('error', (err) => {
      this._redisConnected = false;
      this._lastRedisError = err instanceof Error ? err.message : String(err);
      console.error('[BudgetEngine] Redis connection error:', this._lastRedisError);
    });

    client.on('close', () => {
      this._redisConnected = false;
      this._policiesSynced = false;
      this._modelArmorTemplateUpdatedAtSynced = false;
    });

    client.on('end', () => {
      this._redisConnected = false;
      this._policiesSynced = false;
      this._modelArmorTemplateUpdatedAtSynced = false;
    });

    client.on('ready', () => {
      this._redisConnected = true;
      this._lastRedisError = null;
      void this.handleRedisReady();
    });

    try {
      await client.connect();
      await this.handleRedisReady();
    } catch (err) {
      this._redisConnected = false;
      this._policiesSynced = false;
      this._modelArmorTemplateUpdatedAtSynced = false;
      this._lastRedisError = err instanceof Error ? err.message : String(err);
      console.error('[BudgetEngine] Initial Redis connect/sync failed:', this._lastRedisError);
      // Keep client instance so ioredis can reconnect and `/healthz` + runtime calls honor failClosedOnRedisError.
    }
  }

  private async handleRedisReady(): Promise<void> {
    if (!this.redis) return;
    if (this._resyncInFlight) {
      return this._resyncInFlight;
    }
    this._resyncInFlight = (async () => {
      if (!this.redis) return;
      try {
        this.luaSha = String(await this.redis.script('LOAD', this.luaSource));
        await this.syncAllPoliciesToRedisInternal();
        await this.syncAllTeamStatusesToRedisInternal();
        await this.syncAllModelsToRedisInternal();
        await this.syncOpsSettingsToRedisInternal();
        await this.syncAllUserIdentitiesToRedisInternal();
        await this.syncAllServiceAccountIdentitiesToRedisInternal();
        await this.syncRecentlyRevokedDevicesToRedisInternal();
        await this.syncRevokedServiceAccountsToRedisInternal();
        await this.syncRevokedUsersToRedisInternal();
        if (this.cachedBrokerJwks) {
          await this.redis.set('agy:broker:jwks', JSON.stringify(this.cachedBrokerJwks));
        }
        await this.warmRedisSpendFromSql();
        await this.redis.set('agy:bootstrap:policies_ready', '1');
        this._redisConnected = true;
        this._policiesSynced = true;
        this._lastRedisError = null;
      } catch (err) {
        this._policiesSynced = false;
        this._lastRedisError = err instanceof Error ? err.message : String(err);
        console.error('[BudgetEngine] Redis ready sync failed:', this._lastRedisError);
      } finally {
        this._resyncInFlight = null;
      }
    })();
    return this._resyncInFlight;
  }

  public async ping(timeoutMs = 2_000): Promise<boolean> {
    if (!this.config.redisUrl && !this.injectedRedis) {
      return true;
    }
    if (!this.redis) {
      this._redisConnected = false;
      return false;
    }
    if (typeof this.redis.ping !== 'function') {
      return this._redisConnected;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Redis ping timeout')), timeoutMs);
      });
      const pong = await Promise.race([this.redis.ping(), timeoutPromise]);
      const ok = String(pong).toUpperCase() === 'PONG';
      this._redisConnected = ok;
      if (ok) {
        this._lastRedisError = null;
        if (!this._policiesSynced) {
          await this.handleRedisReady();
        }
      }
      return ok;
    } catch (err) {
      this._redisConnected = false;
      this._lastRedisError = err instanceof Error ? err.message : String(err);
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  public async pingRedis(timeoutMs = 2_000): Promise<boolean> {
    return this.ping(timeoutMs);
  }

  public async close(): Promise<void> {
    if (this.redis) {
      const client = this.redis;
      this.redis = null;
      this.luaSha = null;
      this._redisConnected = false;
      this._policiesSynced = false;
      this._spendWarmFailed = false;
      this._modelArmorTemplateUpdatedAtSynced = false;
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
  }

  private inflightKey(scope: EnforcementScope, scopeId: string, period: string): string {
    return `${scope}:${scopeId}:${period}`;
  }

  public getLocalInflightMicroUsd(
    scope: EnforcementScope,
    scopeId: string,
    now: Date = new Date(),
    billingCycleStartDay = 1,
    timeZone?: string | null,
  ): number {
    const tz = normalizeTimeZone(timeZone ?? this.lastOrgTimeZone);
    const { dayKey, monthKey } = getPeriodKeys(now, tz, billingCycleStartDay);
    const period = scope === 'user_daily' ? dayKey : monthKey;
    return this.localInflight.get(this.inflightKey(scope, scopeId, period)) ?? 0;
  }

  private async runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.lockChain;
    let release!: () => void;
    this.lockChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private enqueuePolicyToPipeline(
    pipe: ReturnType<Redis['pipeline']>,
    policy: BudgetPolicy,
    nowMs: number,
    teamName?: string | null,
  ): number {
    const topupExpEpoch = policy.tempTopupExpiresAt
      ? Math.floor(Date.parse(policy.tempTopupExpiresAt) / 1000)
      : 0;
    const activeGrants = (policy.activeTopupGrants ?? [])
      .filter((g) => g.amountUsd > 0 && Date.parse(g.expiresAt) > nowMs)
      .map((g) => ({
        amount_micro_usd: usdToMicroUsd(g.amountUsd),
        expires_epoch: Math.floor(Date.parse(g.expiresAt) / 1000),
        target_period:
          g.targetPeriod === 'daily' || g.targetPeriod === 'monthly' ? g.targetPeriod : null,
      }));
    const activeTopupsJson = JSON.stringify(activeGrants);
    const activeTopupSumUsd = computeActiveTopupUsd(policy, new Date(nowMs));
    const baseKey = `agy:policy:${policy.scopeType}:${policy.scopeId}`;
    pipe.hset(baseKey, {
      limit_micro_usd: formatMicroUsdInteger(usdToMicroUsd(policy.monthlyUsdLimit)),
      monthly_uncapped: policy.monthlyUncapped ? '1' : '0',
      topup_micro_usd: formatMicroUsdInteger(usdToMicroUsd(activeTopupSumUsd)),
      topup_expires_epoch: String(Number.isFinite(topupExpEpoch) ? topupExpEpoch : 0),
      active_topups_json: activeTopupsJson,
      alert1_pct: String(policy.alertPct1),
      alert2_pct: String(policy.alertPct2),
      downgrade_pct: String(policy.downgradePct),
      hard_stop_pct: String(policy.hardStopPct),
      downgrade_map_json: JSON.stringify(policy.downgradeMap),
      rpm_limit:
        policy.rpmLimit !== null && policy.rpmLimit !== undefined && policy.rpmLimit > 0
          ? String(policy.rpmLimit)
          : '',
      tpm_limit:
        policy.tpmLimit !== null && policy.tpmLimit !== undefined && policy.tpmLimit > 0
          ? String(policy.tpmLimit)
          : '',
      max_parallel_requests:
        policy.maxParallelRequests !== null &&
        policy.maxParallelRequests !== undefined &&
        Number.isFinite(policy.maxParallelRequests) &&
        policy.maxParallelRequests >= 0
          ? String(Math.trunc(policy.maxParallelRequests))
          : '',
      allowed_models_json:
        policy.allowedModelIds && policy.allowedModelIds.length > 0
          ? JSON.stringify(policy.allowedModelIds)
          : '',
      allowed_mcp_servers:
        policy.allowedMcpServers && policy.allowedMcpServers.length > 0
          ? JSON.stringify(policy.allowedMcpServers)
          : '',
      blocked_mcp_servers:
        policy.blockedMcpServers && policy.blockedMcpServers.length > 0
          ? JSON.stringify(policy.blockedMcpServers)
          : '',
      blocked_tools:
        policy.blockedTools && policy.blockedTools.length > 0
          ? JSON.stringify(policy.blockedTools)
          : '',
      max_tool_schema_est_tokens:
        policy.maxToolSchemaEstTokens !== null &&
        policy.maxToolSchemaEstTokens !== undefined &&
        policy.maxToolSchemaEstTokens > 0
          ? String(policy.maxToolSchemaEstTokens)
          : '',
      max_input_tokens_per_request:
        policy.maxInputTokensPerRequest !== null &&
        policy.maxInputTokensPerRequest !== undefined &&
        policy.maxInputTokensPerRequest > 0
          ? String(policy.maxInputTokensPerRequest)
          : '',
      max_cost_usd_per_request:
        policy.maxCostUsdPerRequest !== null &&
        policy.maxCostUsdPerRequest !== undefined &&
        policy.maxCostUsdPerRequest > 0
          ? String(policy.maxCostUsdPerRequest)
          : '',
      enforcement_mode: policy.enforcementMode === 'shadow' ? 'shadow' : 'enforce',
      ...(policy.scopeType === 'team' && teamName && teamName.trim()
        ? { team_name: teamName.trim() }
        : {}),
    });
    let ops = 1;
    if (policy.scopeType === 'user') {
      const dailyKey = `agy:policy:user_daily:${policy.scopeId}`;
      if (policy.dailyUsdLimit !== null && policy.dailyUsdLimit >= 0) {
        const dailyTopup = computeDailyActiveTopup(policy, nowMs);
        pipe.hset(dailyKey, {
          limit_micro_usd: formatMicroUsdInteger(usdToMicroUsd(policy.dailyUsdLimit)),
          monthly_uncapped: '0',
          topup_micro_usd: formatMicroUsdInteger(usdToMicroUsd(dailyTopup.sumUsd)),
          topup_expires_epoch: String(dailyTopup.maxExpiresEpoch),
          active_topups_json: JSON.stringify(dailyTopup.grants),
          alert1_pct: String(policy.alertPct1),
          alert2_pct: String(policy.alertPct2),
          downgrade_pct: String(policy.downgradePct),
          hard_stop_pct: String(policy.hardStopPct),
          enforcement_mode: policy.enforcementMode === 'shadow' ? 'shadow' : 'enforce',
        });
      } else {
        pipe.del(dailyKey);
      }
      ops += 1;
    }
    return ops;
  }

  private async writePolicyToRedis(policy: BudgetPolicy): Promise<void> {
    if (!this.redis) {
      throw new Error('Redis client is not initialized');
    }
    let teamName: string | null = null;
    if (policy.scopeType === 'team' && typeof this.repo.getTeam === 'function') {
      const team = await this.repo.getTeam(policy.scopeId).catch(() => null);
      teamName = team?.name?.trim() || null;
    }
    const pipe = this.redis.pipeline();
    this.enqueuePolicyToPipeline(pipe, policy, Date.now(), teamName);
    const results = await pipe.exec();
    if (!results) {
      throw new Error(
        `Redis pipeline returned null while syncing policy ${policy.scopeType}:${policy.scopeId}`,
      );
    }
    for (const [cmdErr] of results) {
      if (cmdErr) {
        throw cmdErr;
      }
    }
  }

  public async syncPolicyToRedis(policy: BudgetPolicy): Promise<void> {
    if (!this.redis) return;
    try {
      await this.writePolicyToRedis(policy);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this._policiesSynced = false;
      this._lastRedisError = errMsg;
      console.error(
        `[BudgetEngine] Failed to sync policy ${policy.scopeType}:${policy.scopeId} to Redis:`,
        errMsg,
      );
      let failClosed = true;
      try {
        const opsSettings = await this.repo.getOpsSettings();
        failClosed = opsSettings.failClosedOnRedisError;
      } catch {
        failClosed = true;
      }
      if (failClosed) {
        throw new BudgetServiceUnavailableError(
          `Failed to sync budget policy ${policy.scopeType}:${policy.scopeId} to Redis (fail-closed): ${errMsg}`,
        );
      }
    }
  }

  private async syncAllPoliciesToRedisInternal(): Promise<void> {
    if (!this.redis) return;
    const policies = await this.repo.listBudgetPolicies();
    if (policies.length === 0) return;
    const nowMs = Date.now();
    await this.runChunkedPipeline(
      policies,
      (pipe, policy) => this.enqueuePolicyToPipeline(pipe, policy, nowMs),
      'syncing budget policies',
    );
  }

  public async syncAllPoliciesToRedis(): Promise<void> {
    if (!this.redis) return;
    try {
      await this.syncAllPoliciesToRedisInternal();
      await this.syncAllTeamStatusesToRedisInternal();
      if (!this._spendWarmFailed) {
        await this.redis.set('agy:bootstrap:policies_ready', '1');
        this._policiesSynced = true;
        this._lastRedisError = null;
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this._policiesSynced = false;
      this._lastRedisError = errMsg;
      console.error('[BudgetEngine] syncAllPoliciesToRedis failed:', errMsg);
      let failClosed = true;
      try {
        const opsSettings = await this.repo.getOpsSettings();
        failClosed = opsSettings.failClosedOnRedisError;
      } catch {
        failClosed = true;
      }
      if (failClosed) {
        throw new BudgetServiceUnavailableError(
          `Failed to sync budget policies to Redis (fail-closed): ${errMsg}`,
        );
      }
    }
  }

  public async deletePolicyFromRedis(scopeType: ScopeType, scopeId: string): Promise<void> {
    if (!this.redis || !this._redisConnected) return;
    const keys = [`agy:policy:${scopeType}:${scopeId}`];
    if (scopeType === 'user') {
      keys.push(`agy:policy:user_daily:${scopeId}`);
    } else if (scopeType === 'team') {
      keys.push(`agy:revoked:team:${scopeId}`);
    }
    try {
      if (typeof this.redis.pipeline === 'function') {
        const pipe = this.redis.pipeline();
        for (const key of keys) {
          pipe.del(key);
        }
        const results = await pipe.exec();
        if (results) {
          for (const [cmdErr] of results) {
            if (cmdErr) throw cmdErr;
          }
        }
      } else {
        for (const key of keys) {
          await this.redis.del(key);
        }
      }
    } catch (err) {
      console.error(
        `[BudgetEngine] Failed to delete policy '${scopeType}:${scopeId}' from Redis:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private static serializeModelForRedis(model: ModelCatalogEntry): Record<string, string> {
    const deploymentBackend = model.deploymentBackend ?? 'vertex_model_garden_maas';
    const wireProtocol = model.wireProtocol ?? 'genai';
    const egressBoundary =
      model.egressBoundary ??
      (deploymentBackend === 'vertex_model_garden_maas' ||
      deploymentBackend === 'vertex_dedicated_endpoint'
        ? 'in_perimeter_gcp'
        : 'external_egress');
    const lifecycleStatus = model.lifecycleStatus ?? 'active';
    const normalizedEffortLevels = normalizeEffortLevels(model.effortLevels);
    const extendedModel = model as ModelCatalogEntry & {
      cacheCreationInputUsdPer1m?: number | null;
      longContextOutputMultiplier?: number | null;
    };
    const cacheCreationInputUsdPer1m =
      typeof extendedModel.cacheCreationInputUsdPer1m === 'number' &&
      Number.isFinite(extendedModel.cacheCreationInputUsdPer1m)
        ? extendedModel.cacheCreationInputUsdPer1m
        : Number((model.inputUsdPer1m * 1.25).toFixed(6));
    const longContextOutputMultiplier =
      typeof extendedModel.longContextOutputMultiplier === 'number' &&
      Number.isFinite(extendedModel.longContextOutputMultiplier)
        ? extendedModel.longContextOutputMultiplier
        : model.longContextMultiplier;
    return {
      enabled: model.enabled ? 'true' : 'false',
      display_name: model.displayName,
      provider: model.provider,
      input_usd_per_1m: String(model.inputUsdPer1m),
      output_usd_per_1m: String(model.outputUsdPer1m),
      cached_input_usd_per_1m: String(model.cachedInputUsdPer1m),
      cache_creation_input_usd_per_1m: String(cacheCreationInputUsdPer1m),
      cache_write_usd_per_1m:
        model.cacheWriteUsdPer1m != null ? String(model.cacheWriteUsdPer1m) : '',
      cache_write_effective_at: model.cacheWriteEffectiveAt ?? '',
      thinking_output_usd_per_1m: String(model.thinkingOutputUsdPer1m),
      long_context_threshold: String(model.longContextThreshold),
      long_context_multiplier: String(model.longContextMultiplier),
      long_context_output_multiplier: String(longContextOutputMultiplier),
      downgrade_target_model_id: model.downgradeTargetModelId ?? '',
      fallback_model_ids: JSON.stringify(model.fallbackModelIds ?? []),
      effort_levels: normalizedEffortLevels !== null ? JSON.stringify(normalizedEffortLevels) : '',
      context_window_tokens: String(model.contextWindowTokens ?? ''),
      max_output_tokens: String(model.maxOutputTokens ?? ''),
      supports_images: String(model.supportsImages ?? ''),
      deployment_backend: deploymentBackend,
      wire_protocol: wireProtocol,
      egress_boundary: egressBoundary,
      lifecycle_status: lifecycleStatus,
      last_live_test_status: model.lastLiveTestStatus ?? '',
      pilot_team_ids: JSON.stringify(model.pilotTeamIds ?? []),
      deprecation_notice: model.deprecationNotice ?? '',
      replacement_model_id: model.replacementModelId ?? '',
    };
  }

  private async isFailClosedOnRedisError(): Promise<boolean> {
    try {
      const opsSettings = await this.repo.getOpsSettings();
      return opsSettings.failClosedOnRedisError;
    } catch {
      return true;
    }
  }

  public async syncModelToRedis(model: ModelCatalogEntry): Promise<void> {
    if (!this.redis) return;
    try {
      await this.redis.hset(
        `agy:model:${model.modelId}`,
        BudgetEngine.serializeModelForRedis(model),
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this._lastRedisError = errMsg;
      console.error(
        `[BudgetEngine] Failed to sync model '${model.modelId}' to Redis:`,
        errMsg,
      );
      if (await this.isFailClosedOnRedisError()) {
        throw new BudgetServiceUnavailableError(
          `Failed to sync model '${model.modelId}' to Redis (fail-closed): ${errMsg}`,
        );
      }
    }
  }

  /**
   * Writes an explicit fail-closed tombstone in Redis (`enabled='false'`, `lifecycle_status='draft'`)
   * for deleted static `config.yaml` models so the Gateway never fails open to serving them.
   */
  public async tombstoneDeletedModelInRedis(modelId: string): Promise<void> {
    if (!this.redis) return;
    const key = `agy:model:${modelId.trim().toLowerCase()}`;
    try {
      await this.redis.hset(key, {
        enabled: 'false',
        lifecycle_status: 'draft',
        last_live_test_status: 'failed',
        pilot_team_ids: '[]',
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this._lastRedisError = errMsg;
      console.error(
        `[BudgetEngine] Failed to tombstone deleted model '${modelId}' in Redis:`,
        errMsg,
      );
      if (await this.isFailClosedOnRedisError()) {
        throw new BudgetServiceUnavailableError(
          `Failed to tombstone deleted model '${modelId}' in Redis (fail-closed): ${errMsg}`,
        );
      }
    }
  }

  public async deleteModelFromRedis(modelId: string): Promise<void> {
    if (!this.redis) return;
    try {
      await this.redis.del(`agy:model:${modelId}`);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this._lastRedisError = errMsg;
      console.error(
        `[BudgetEngine] Failed to delete model '${modelId}' from Redis:`,
        errMsg,
      );
      if (await this.isFailClosedOnRedisError()) {
        throw new BudgetServiceUnavailableError(
          `Failed to delete model '${modelId}' from Redis (fail-closed): ${errMsg}`,
        );
      }
    }
  }

  private async syncAllModelsToRedisInternal(): Promise<void> {
    if (!this.redis) return;
    const models = await this.repo.listModels();
    const activeIds = new Set(models.map((m) => m.modelId));
    type ModelOp =
      | { kind: 'hset'; model: ModelCatalogEntry }
      | { kind: 'del'; modelId: string };
    const ops: ModelOp[] = models.map((model) => ({ kind: 'hset', model }));
    for (const legacyId of DEPRECATED_LEGACY_MODEL_IDS) {
      if (!activeIds.has(legacyId)) {
        ops.push({ kind: 'del', modelId: legacyId });
      }
    }
    await this.runChunkedPipeline(
      ops,
      (pipe, op) => {
        if (op.kind === 'hset') {
          pipe.hset(
            `agy:model:${op.model.modelId}`,
            BudgetEngine.serializeModelForRedis(op.model),
          );
        } else {
          pipe.del(`agy:model:${op.modelId}`);
        }
        return 1;
      },
      'syncing models',
    );
  }

  public async syncAllModelsToRedis(): Promise<void> {
    if (!this.redis) return;
    try {
      await this.syncAllModelsToRedisInternal();
    } catch (err) {
      console.error(
        '[BudgetEngine] syncAllModelsToRedis failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private async syncOpsSettingsToRedisInternal(ops?: OpsSettings): Promise<void> {
    if (!this.redis) return;
    const settings = ops ?? (await this.repo.getOpsSettings());
    const payload: Record<string, string> = {
      model_armor_mode: settings.modelArmorMode,
      model_armor_template_id: settings.modelArmorTemplateId ?? '',
      model_armor_tool_result_pi_action: settings.modelArmorToolResultPiAction ?? 'leave_out',
      default_reset_timezone: normalizeTimeZone(settings.defaultResetTimezone),
      auto_downgrade_enabled: settings.autoDowngradeEnabled ? 'true' : 'false',
      default_downgrade_model_id: settings.defaultDowngradeModelId ?? '',
      default_fallback_model_ids: JSON.stringify(settings.defaultFallbackModelIds ?? []),
      allow_phase1_static_keys: settings.allowPhase1StaticKeys ? 'true' : 'false',
      fail_closed_on_redis_error: settings.failClosedOnRedisError ? 'true' : 'false',
      slack_webhook_url: settings.slackWebhookUrl?.startsWith('enc:wh:v1:')
        ? ''
        : (settings.slackWebhookUrl ?? ''),
      teams_webhook_url: settings.teamsWebhookUrl?.startsWith('enc:wh:v1:')
        ? ''
        : (settings.teamsWebhookUrl ?? ''),
      alert_email_recipients: JSON.stringify(settings.alertEmailRecipients ?? []),
      deployment_profile: settings.deploymentProfile ?? 'enterprise',
      zero_exposure_broker_enabled:
        (settings.zeroExposureBrokerEnabled ?? true) ? 'true' : 'false',
      enforce_antigravity_client_only:
        (settings.enforceAntigravityClientOnly ?? false) ? 'true' : 'false',
      copilot_enabled: (settings.copilotEnabled ?? true) ? 'true' : 'false',
      copilot_default_model_id: settings.copilotDefaultModelId ?? '',
      copilot_small_task_model_id:
        settings.copilotSmallTaskModelId !== undefined
          ? (settings.copilotSmallTaskModelId ?? '')
          : 'gemini-4-hydrogen',
      claude_code_enabled: (settings.claudeCodeEnabled ?? false) ? 'true' : 'false',
      claude_code_default_model_id: settings.claudeCodeDefaultModelId ?? '',
      claude_code_small_task_model_id: settings.claudeCodeSmallTaskModelId ?? '',
      claude_code_opus_model_id: settings.claudeCodeOpusModelId ?? '',
      claude_code_sonnet_model_id: settings.claudeCodeSonnetModelId ?? '',
      claude_code_disable_nonessential_traffic:
        (settings.claudeCodeDisableNonessentialTraffic ?? false) ? 'true' : 'false',
      codex_enabled: (settings.codexEnabled ?? false) ? 'true' : 'false',
      codex_default_model_id: settings.codexDefaultModelId ?? '',
      codex_reasoning_effort: settings.codexReasoningEffort ?? '',
      allow_pipe_to_shell_installers:
        (settings.allowPipeToShellInstallers ?? false) ? 'true' : 'false',
      primary_distribution_channel:
        settings.primaryDistributionChannel ?? 'ide_extension',
      runaway_hourly_usd_threshold: String(settings.runawayHourlyUsdThreshold ?? 15),
      min_client_version: settings.minClientVersion ?? '',
      billing_cycle_start_day: String(
        normalizeBillingCycleStartDay(settings.billingCycleStartDay ?? 1),
      ),
      pending_billing_cycle_start_day:
        settings.pendingBillingCycleStartDay !== null &&
        settings.pendingBillingCycleStartDay !== undefined
          ? String(normalizeBillingCycleStartDay(settings.pendingBillingCycleStartDay))
          : '',
      pending_billing_cycle_effective_at:
        settings.pendingBillingCycleEffectiveAt?.trim() ?? '',
    };
    // Only write model_armor_template_updated_at when this instance has observed a timestamp
    // or explicitly cleared it, so fresh replicas and Cloud Run jobs do not overwrite Redis
    // back to '' and resurrect stale 24h cached verdicts.
    if (this.modelArmorTemplateUpdatedAt !== null || !this._modelArmorTemplateUpdatedAtSynced) {
      payload.model_armor_template_updated_at = this.modelArmorTemplateUpdatedAt ?? '';
    }
    await this.redis.hset('agy:ops:settings', payload);
    this._modelArmorTemplateUpdatedAtSynced = true;
  }

  /**
   * Records the latest observed Model Armor template update timestamp and publishes it to
   * `agy:ops:settings` when changed (or after a prior Redis write failed).
   */
  public async setModelArmorTemplateUpdatedAt(ts: string | null): Promise<void> {
    const normalized = ts && ts.trim() ? ts.trim() : null;
    if (normalized === this.modelArmorTemplateUpdatedAt && this._modelArmorTemplateUpdatedAtSynced) {
      return;
    }
    this.modelArmorTemplateUpdatedAt = normalized;
    this._modelArmorTemplateUpdatedAtSynced = false;
    if (!this.redis) return;
    try {
      await this.redis.hset('agy:ops:settings', {
        model_armor_template_updated_at: normalized ?? '',
      });
      this._modelArmorTemplateUpdatedAtSynced = true;
    } catch (err) {
      console.error(
        '[BudgetEngine] setModelArmorTemplateUpdatedAt failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  public async syncOpsSettingsToRedis(ops?: OpsSettings): Promise<void> {
    if (!this.redis) return;
    try {
      await this.syncOpsSettingsToRedisInternal(ops);
    } catch (err) {
      console.error(
        '[BudgetEngine] syncOpsSettingsToRedis failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * Publishes the broker's ES256 public JWKS to Redis (`agy:broker:jwks`) so LiteLLM Gateway
   * verifies `agy_bt_...` device-bound tokens with zero Control Plane round-trips.
   */
  public async syncBrokerJwksToRedis(jwks: BrokerJwks): Promise<void> {
    this.cachedBrokerJwks = jwks;
    if (!this.redis) return;
    try {
      await this.redis.set('agy:broker:jwks', JSON.stringify(jwks));
      this.lastBrokerJwksEnsureAt = Date.now();
    } catch (err) {
      console.error(
        '[BudgetEngine] syncBrokerJwksToRedis failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * Self-healing JWKS publisher: re-writes `agy:broker:jwks` to Redis if at least
   * `minIntervalMs` has elapsed (or when `agy:broker:jwks` is missing after a Redis reset/flush).
   */
  public async ensureBrokerJwksInRedis(
    jwks: BrokerJwks,
    minIntervalMs = 30_000,
  ): Promise<void> {
    this.cachedBrokerJwks = jwks;
    if (!this.redis) return;
    const now = Date.now();
    if (now - this.lastBrokerJwksEnsureAt < minIntervalMs) {
      return;
    }
    try {
      await this.redis.set('agy:broker:jwks', JSON.stringify(jwks));
      this.lastBrokerJwksEnsureAt = now;
    } catch (err) {
      console.error(
        '[BudgetEngine] ensureBrokerJwksInRedis failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * Re-populates `agy:revoked:device:<deviceId>` keys in Redis from durable SQL records
   * after a Redis restart or flush so recently revoked DPoP devices can never silently
   * resurrect with unexpired short-lived ES256 broker tokens.
   */
  private async syncRecentlyRevokedDevicesToRedisInternal(): Promise<void> {
    if (!this.redis) return;
    let windowSeconds = 3600;
    try {
      const ops = await this.repo.getOpsSettings();
      const tokenTtl = Math.max(300, Math.round(ops.brokerAccessTokenTtlSeconds ?? 900));
      windowSeconds = Math.max(3600, tokenTtl * 2);
    } catch {
      windowSeconds = 3600;
    }

    const nowMs = Date.now();
    const pendingRevocations = new Map<string, number>();

    // Include any unexpired local revocation entries first
    for (const [deviceId, expMs] of this.localRevokedDevices.entries()) {
      const remSec = Math.ceil((expMs - nowMs) / 1000);
      if (remSec > 0) {
        pendingRevocations.set(deviceId, Math.max(60, remSec));
      } else {
        this.localRevokedDevices.delete(deviceId);
      }
    }

    // Scan recently revoked devices from SQL (up to 500 devices)
    const maxPages = 5;
    for (let page = 1; page <= maxPages; page += 1) {
      const pageRes = await this.repo.listEnrolledDevices({
        status: 'revoked',
        page,
        pageSize: 100,
      });
      for (const dev of pageRes.items) {
        if (!dev.deviceId) continue;
        const revokedMs = dev.revokedAt ? Date.parse(dev.revokedAt) : Number.NaN;
        if (Number.isFinite(revokedMs)) {
          const ageSeconds = Math.floor((nowMs - revokedMs) / 1000);
          if (ageSeconds > windowSeconds) continue;
          const remainingTtl = Math.max(60, windowSeconds - Math.max(0, ageSeconds));
          const existing = pendingRevocations.get(dev.deviceId) ?? 0;
          if (remainingTtl > existing) {
            pendingRevocations.set(dev.deviceId, remainingTtl);
          }
        } else {
          // Conservative fallback if revoked_at was null on a revoked device row
          if (!pendingRevocations.has(dev.deviceId)) {
            pendingRevocations.set(dev.deviceId, windowSeconds);
          }
        }
      }
      if (page >= pageRes.totalPages) break;
    }

    if (pendingRevocations.size === 0) return;

    const entries = Array.from(pendingRevocations.entries());
    if (typeof this.redis.pipeline === 'function') {
      await this.runChunkedPipeline(
        entries,
        (pipe, [deviceId, ttl]) => {
          pipe.set(`agy:revoked:device:${deviceId}`, '1', 'EX', ttl);
          return 1;
        },
        're-populating revoked devices',
      );
    } else {
      for (const [deviceId, ttl] of entries) {
        await this.redis.set(`agy:revoked:device:${deviceId}`, '1', 'EX', ttl);
      }
    }
  }

  /**
   * Re-populates `agy:revoked:sa:<saId>` tombstones in Redis after a Redis reconnect/flush
   * so revoked non-human workload service accounts cannot reuse short-lived workload tokens.
   */
  private async syncRevokedServiceAccountsToRedisInternal(): Promise<void> {
    if (!this.redis) return;
    const nowMs = Date.now();
    const pendingRevocations = new Map<string, number>();

    for (const [saId, expMs] of this.localRevokedServiceAccounts.entries()) {
      const remSec = Math.ceil((expMs - nowMs) / 1000);
      if (remSec > 0) {
        pendingRevocations.set(saId, Math.max(60, remSec));
      } else {
        this.localRevokedServiceAccounts.delete(saId);
      }
    }

    const revokedSas = await this.repo
      .listServiceAccounts({ status: 'revoked' })
      .catch(() => []);
    for (const sa of revokedSas) {
      if (!sa.saId) continue;
      if (!pendingRevocations.has(sa.saId)) {
        pendingRevocations.set(sa.saId, 86_400);
      }
    }

    if (pendingRevocations.size === 0) return;

    const entries = Array.from(pendingRevocations.entries());
    if (typeof this.redis.pipeline === 'function') {
      await this.runChunkedPipeline(
        entries,
        (pipe, [saId, ttl]) => {
          pipe.set(`agy:revoked:sa:${saId}`, '1', 'EX', ttl);
          return 1;
        },
        're-populating revoked service accounts',
      );
    } else {
      for (const [saId, ttl] of entries) {
        await this.redis.set(`agy:revoked:sa:${saId}`, '1', 'EX', ttl);
      }
    }
  }

  /**
   * Immediately flags a revoked non-human workload Service Account in Redis
   * (`agy:revoked:sa:<saId>`, EX 86400) so already-minted `agy_workload_bt` tokens
   * are rejected instantly by LiteLLM Gateway `custom_auth.py`.
   */
  public async revokeServiceAccountInRedis(
    saId: string,
    ttlSeconds = 86_400,
    options?: { throwOnError?: boolean },
  ): Promise<void> {
    const trimmed = saId.trim();
    if (!trimmed) return;
    const ttl = Math.max(60, Math.floor(ttlSeconds));
    this.localRevokedServiceAccounts.set(trimmed, Date.now() + ttl * 1000);
    if (!this.redis) return;
    try {
      await this.redis.set(`agy:revoked:sa:${trimmed}`, '1', 'EX', ttl);
    } catch (err) {
      console.error(
        `[BudgetEngine] revokeServiceAccountInRedis failed for service account '${trimmed}':`,
        err instanceof Error ? err.message : String(err),
      );
      if (options?.throwOnError) throw err;
    }
  }

  public async clearRevokedServiceAccountInRedis(saId: string): Promise<void> {
    const trimmed = saId.trim();
    if (!trimmed) return;
    this.localRevokedServiceAccounts.delete(trimmed);
    if (!this.redis) return;
    try {
      await this.redis.del(`agy:revoked:sa:${trimmed}`);
    } catch (err) {
      console.error(
        `[BudgetEngine] clearRevokedServiceAccountInRedis failed for service account '${trimmed}':`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * Immediately flags a revoked device ID in Redis (`agy:revoked:device:<deviceId>` TTL 3600s)
   * so already-minted short-lived broker access tokens are rejected instantly on the Gateway.
   */
  public async revokeDeviceInRedis(
    deviceId: string,
    ttlSeconds = 3600,
    options?: { throwOnError?: boolean },
  ): Promise<void> {
    const trimmed = deviceId.trim();
    if (!trimmed) return;
    const ttl = Math.max(60, Math.floor(ttlSeconds));
    this.localRevokedDevices.set(trimmed, Date.now() + ttl * 1000);
    if (!this.redis) return;
    try {
      await this.redis.set(`agy:revoked:device:${trimmed}`, '1', 'EX', ttl);
    } catch (err) {
      console.error(
        `[BudgetEngine] revokeDeviceInRedis failed for device '${trimmed}':`,
        err instanceof Error ? err.message : String(err),
      );
      if (options?.throwOnError) throw err;
    }
  }

  /**
   * Re-populates `agy:revoked:user:<userId>` tombstones in Redis after a Redis reconnect/flush
   * for all inactive (offboarded/suspended) users plus any unexpired local revocations.
   */
  private async syncRevokedUsersToRedisInternal(): Promise<void> {
    if (!this.redis) return;
    let defaultTtl = 3600;
    try {
      const ops = await this.repo.getOpsSettings();
      const tokenTtl = Math.max(300, Math.round(ops.brokerAccessTokenTtlSeconds ?? 900));
      defaultTtl = Math.max(3600, tokenTtl * 2);
    } catch {
      defaultTtl = 3600;
    }

    const nowMs = Date.now();
    const pendingRevocations = new Map<string, number>();

    for (const [userId, expMs] of this.localRevokedUsers.entries()) {
      const remSec = Math.ceil((expMs - nowMs) / 1000);
      if (remSec > 0) {
        pendingRevocations.set(userId, Math.max(60, remSec));
      } else {
        this.localRevokedUsers.delete(userId);
      }
    }

    const [offboardedUsers, suspendedUsers] = await Promise.all([
      this.repo.listUsers({ status: 'offboarded' }).catch(() => []),
      this.repo.listUsers({ status: 'suspended' }).catch(() => []),
    ]);
    for (const u of [...offboardedUsers, ...suspendedUsers]) {
      if (!u.userId) continue;
      const existingTtl = pendingRevocations.get(u.userId) ?? 0;
      if (defaultTtl > existingTtl) {
        pendingRevocations.set(u.userId, defaultTtl);
      }
    }

    if (pendingRevocations.size === 0) return;

    const entries = Array.from(pendingRevocations.entries());
    if (typeof this.redis.pipeline === 'function') {
      await this.runChunkedPipeline(
        entries,
        (pipe, [userId, ttl]) => {
          pipe.set(`agy:revoked:user:${userId}`, '1', 'EX', ttl);
          return 1;
        },
        're-populating revoked users',
      );
    } else {
      for (const [userId, ttl] of entries) {
        await this.redis.set(`agy:revoked:user:${userId}`, '1', 'EX', ttl);
      }
    }
  }

  /**
   * Publishes a team's active status and cohort expiration into Redis:
   * - Sets `agy:revoked:team:<teamId> = "1"` when inactive (or removes it when active)
   * - Updates `team_active` ("true"|"false") and `cohort_expires_at` on `agy:policy:team:<teamId>`
   */
  public async syncTeamStatusToRedis(team: Team): Promise<void> {
    if (!this.redis) return;
    const teamId = team.teamId.trim();
    if (!teamId) return;
    try {
      if (typeof this.redis.pipeline === 'function') {
        const pipe = this.redis.pipeline();
        if (team.active) {
          pipe.del(`agy:revoked:team:${teamId}`);
        } else {
          pipe.set(`agy:revoked:team:${teamId}`, '1');
        }
        pipe.hset(`agy:policy:team:${teamId}`, {
          team_active: team.active ? 'true' : 'false',
          cohort_expires_at: team.expiresAt ?? '',
          ...(team.name && team.name.trim() ? { team_name: team.name.trim() } : {}),
        });
        const results = await pipe.exec();
        if (results) {
          for (const [cmdErr] of results) {
            if (cmdErr) throw cmdErr;
          }
        }
      } else {
        if (team.active) {
          await this.redis.del(`agy:revoked:team:${teamId}`);
        } else {
          await this.redis.set(`agy:revoked:team:${teamId}`, '1');
        }
        await this.redis.hset(`agy:policy:team:${teamId}`, {
          team_active: team.active ? 'true' : 'false',
          cohort_expires_at: team.expiresAt ?? '',
          ...(team.name && team.name.trim() ? { team_name: team.name.trim() } : {}),
        });
      }
    } catch (err) {
      console.error(
        `[BudgetEngine] syncTeamStatusToRedis failed for team '${teamId}':`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private async syncAllTeamStatusesToRedisInternal(): Promise<void> {
    if (!this.redis) return;
    const teams = await this.repo.listTeams().catch(() => []);
    if (teams.length === 0) return;
    await this.runChunkedPipeline(
      teams,
      (pipe, team) => {
        if (team.active) {
          pipe.del(`agy:revoked:team:${team.teamId}`);
        } else {
          pipe.set(`agy:revoked:team:${team.teamId}`, '1');
        }
        pipe.hset(`agy:policy:team:${team.teamId}`, {
          team_active: team.active ? 'true' : 'false',
          cohort_expires_at: team.expiresAt ?? '',
          ...(team.name && team.name.trim() ? { team_name: team.name.trim() } : {}),
        });
        return 2;
      },
      'syncing team active statuses',
    );
  }

  /**
   * Immediately flags all enrolled devices for a user (and a user-level tombstone
   * `agy:revoked:user:<userId>`) in Redis so short-lived DPoP broker access tokens
   * are rejected instantly on the Gateway upon suspension or offboarding.
   */
  public async revokeUserInRedis(
    userId: string,
    deviceIdsOrEmail?: string[] | string,
    ttlSeconds = 3600,
    options?: { throwOnError?: boolean },
  ): Promise<void> {
    const trimmed = userId.trim();
    if (!trimmed) return;
    const ttl = Math.max(60, Math.floor(ttlSeconds));
    this.localRevokedUsers.set(trimmed, Date.now() + ttl * 1000);
    let ids: string[];
    if (Array.isArray(deviceIdsOrEmail)) {
      ids = deviceIdsOrEmail;
    } else {
      const devicesRes = await this.repo
        .listEnrolledDevices({ userId: trimmed, status: 'all', page: 1, pageSize: 200 })
        .catch(() => null);
      ids = devicesRes ? devicesRes.items.map((d) => d.deviceId) : [];
    }
    let firstErr: unknown;
    for (const did of ids) {
      try {
        await this.revokeDeviceInRedis(did, ttl, options);
      } catch (err) {
        if (firstErr === undefined) firstErr = err;
      }
    }
    if (!this.redis) {
      if (firstErr !== undefined && options?.throwOnError) throw firstErr;
      return;
    }
    try {
      await this.redis.set(`agy:revoked:user:${trimmed}`, '1', 'EX', ttl);
    } catch (err) {
      console.error(
        `[BudgetEngine] revokeUserInRedis failed for user '${trimmed}':`,
        err instanceof Error ? err.message : String(err),
      );
      if (firstErr === undefined) firstErr = err;
    }
    if (firstErr !== undefined && options?.throwOnError) throw firstErr;
  }

  /**
   * Lifts the block that `revokeUserInRedis` put on a person. Call it whenever an account goes back
   * to active: otherwise the Gateway keeps refusing the person until the block runs out, although
   * the account is active and signing in works again. Revoked devices stay revoked, so the person
   * signs in again on each workstation.
   */
  public async restoreUserInRedis(userId: string): Promise<void> {
    const trimmed = userId.trim();
    if (!trimmed) return;
    this.localRevokedUsers.delete(trimmed);
    if (!this.redis) return;
    try {
      await this.redis.del(`agy:revoked:user:${trimmed}`);
    } catch (err) {
      console.error(
        `[BudgetEngine] restoreUserInRedis failed for user '${trimmed}':`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * Checks whether a DPoP proof `jti` is fresh and atomically records it for 180s
   * (`SET agy:dpop:jti:<sha256hex(jti)> 1 EX 180 NX`), falling back to an in-memory
   * TTL map when Redis is absent. Returns `true` if fresh (unused), `false` if replayed.
   */
  public async checkAndStoreDpopJti(jti: string, ttlSeconds = 300): Promise<boolean> {
    const trimmed = jti.trim();
    if (!trimmed) return false;
    const ttl = Math.max(30, Math.floor(ttlSeconds));
    const digest = crypto.createHash('sha256').update(trimmed, 'utf8').digest('hex');

    if (this.redis) {
      try {
        const res = await this.redis.set(`agy:dpop:jti:${digest}`, '1', 'EX', ttl, 'NX');
        return res === 'OK';
      } catch (err) {
        console.error(
          '[BudgetEngine] checkAndStoreDpopJti Redis error (falling back to local store):',
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    const nowMs = Date.now();
    if (this.localDpopJtis.size > 1000) {
      for (const [k, expMs] of this.localDpopJtis.entries()) {
        if (expMs <= nowMs) {
          this.localDpopJtis.delete(k);
        }
      }
    }
    const existingExp = this.localDpopJtis.get(digest);
    if (existingExp !== undefined && existingExp > nowMs) {
      return false;
    }
    this.localDpopJtis.set(digest, nowMs + ttl * 1000);
    return true;
  }

  /**
   * Increments the failed userCode verification counter for an enrollment in Redis when connected.
   * Returns the incremented count, or `null` when Redis is absent/unavailable so callers can
   * cleanly fall back to a local in-memory Map.
   */
  public async incrementEnrollmentApprovalFailuresInRedis(
    enrollmentId: string,
    ttlSeconds = 600,
  ): Promise<number | null> {
    const trimmed = enrollmentId.trim();
    if (!trimmed || !this.redis) return null;
    const ttl = Math.max(30, Math.floor(ttlSeconds));
    const key = `agy:broker:approve_fail:${trimmed}`;
    try {
      if (typeof this.redis.incr !== 'function') return null;
      const count = Number(await this.redis.incr(key));
      if (count === 1 && typeof this.redis.expire === 'function') {
        await this.redis.expire(key, ttl);
      }
      return Number.isFinite(count) ? count : null;
    } catch {
      return null;
    }
  }

  /**
   * Clears the failed userCode verification counter for an enrollment in Redis (if connected).
   */
  public async clearEnrollmentApprovalFailuresInRedis(enrollmentId: string): Promise<void> {
    const trimmed = enrollmentId.trim();
    if (!trimmed || !this.redis) return;
    try {
      if (typeof this.redis.del === 'function') {
        await this.redis.del(`agy:broker:approve_fail:${trimmed}`);
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  private static serializeUserIdentityForRedis(
    user: User,
    policy?: BudgetPolicy | null,
    cohortExpiresAt?: string | null,
    teamActive = true,
    memberships?: UserTeamMembership[],
  ): string {
    const secondaryTeamIds: string[] = [];
    const teamBuMap: Record<string, string> = {
      [user.teamId]: user.buId,
    };
    if (Array.isArray(memberships)) {
      for (const m of memberships) {
        if (!m.teamId) continue;
        teamBuMap[m.teamId] = m.buId || user.buId;
        if (
          m.membershipType === 'secondary' &&
          m.teamId !== user.teamId &&
          !secondaryTeamIds.includes(m.teamId)
        ) {
          secondaryTeamIds.push(m.teamId);
        }
      }
    }
    return JSON.stringify({
      org_id: user.orgId,
      bu_id: user.buId,
      team_id: user.teamId,
      secondary_team_ids: secondaryTeamIds,
      team_bu_map: teamBuMap,
      user_id: user.userId,
      user_email: user.email.toLowerCase(),
      display_name: user.displayName,
      role: user.role,
      status: teamActive ? user.status : 'suspended',
      team_active: teamActive,
      tpm_limit: policy?.tpmLimit ?? null,
      rpm_limit: policy?.rpmLimit ?? null,
      max_parallel_requests: policy?.maxParallelRequests ?? null,
      cohort_expires_at: cohortExpiresAt ?? null,
    });
  }

  /**
   * Mirrors a user's hierarchy/status/velocity-limits/cohort-expiry/multi-team record into Redis
   * under both `agy:user_email:<email>` (for mTLS cert resolution) and `agy:user_id:<userId>`
   * (for ES256+DPoP broker tokens & virtual key directory override) so LiteLLM Gateway resolves
   * identities in <1 ms and immediately blocks suspended/offboarded accounts or expired cohorts.
   */
  public async syncUserIdentityToRedis(
    user: User,
    options?: { throwOnError?: boolean },
  ): Promise<void> {
    if (!this.redis) return;
    try {
      const [policy, team, memberships] = await Promise.all([
        this.repo.getBudgetPolicy('user', user.userId),
        this.repo.getTeam(user.teamId),
        this.repo.listUserMemberships(user.userId).catch(() => []),
      ]);
      const serialized = BudgetEngine.serializeUserIdentityForRedis(
        user,
        policy,
        team?.expiresAt ?? null,
        team ? team.active : true,
        memberships,
      );
      const emailKey = `agy:user_email:${user.email.trim().toLowerCase()}`;
      const userIdKey = `agy:user_id:${user.userId}`;
      const pipe = this.redis.pipeline();
      pipe.set(emailKey, serialized);
      pipe.set(userIdKey, serialized);
      const results = await pipe.exec();
      if (!results) {
        throw new Error('Redis pipeline returned null while syncing user identity');
      }
      for (const [cmdErr] of results) {
        if (cmdErr) throw cmdErr;
      }
    } catch (err) {
      console.error(
        `[BudgetEngine] Failed to sync user identity '${user.email}' to Redis:`,
        err instanceof Error ? err.message : String(err),
      );
      if (options?.throwOnError) throw err;
      const ops = await this.repo.getOpsSettings().catch(() => null);
      if (ops?.failClosedOnRedisError) {
        throw new BudgetServiceUnavailableError(
          `Failed to sync user identity to Redis (fail-closed): ${err instanceof Error ? err.message : 'Redis error'}`,
        );
      }
    }
  }

  private static serializeServiceAccountIdentityForRedis(
    sa: ServiceAccount,
    team?: Team | null,
  ): string {
    const teamActive = team ? team.active : true;
    return JSON.stringify({
      org_id: sa.orgId,
      bu_id: sa.buId,
      team_id: sa.teamId,
      user_id: `sa:${sa.saId}`,
      sa_id: sa.saId,
      sa_name: sa.name,
      user_email: `sa-${sa.saId}@workload.internal`,
      status: sa.status,
      team_active: teamActive,
      cohort_expires_at: team?.expiresAt ?? null,
      revoked_before: sa.revokedBefore ?? null,
      allowed_cidrs: sa.allowedCidrs ?? [],
      allowed_models: sa.allowedModelIds ?? null,
    });
  }

  /**
   * Publishes live Service Account metadata (`agy:user_id:sa:<saId>`) into Redis so
   * `gateway/custom_auth.py` immediately enforces narrowed `allowed_cidrs`, `allowed_models`,
   * `team_id`, `team_active`, and `cohort_expires_at` on already-minted workload tokens.
   */
  public async syncServiceAccountIdentityToRedis(
    sa: ServiceAccount,
    options?: { throwOnError?: boolean },
  ): Promise<void> {
    if (!this.redis) return;
    const team = await this.repo.getTeam(sa.teamId).catch(() => null);
    const serialized = BudgetEngine.serializeServiceAccountIdentityForRedis(sa, team);
    try {
      await this.redis.set(`agy:user_id:sa:${sa.saId}`, serialized);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this._lastRedisError = errMsg;
      console.error(
        `[BudgetEngine] Failed to sync service account identity '${sa.saId}' to Redis:`,
        errMsg,
      );
      if (options?.throwOnError) throw err;
      if (await this.isFailClosedOnRedisError()) {
        throw new BudgetServiceUnavailableError(
          `Failed to sync service account '${sa.saId}' to Redis (fail-closed): ${errMsg}`,
        );
      }
    }
  }

  private async syncAllServiceAccountIdentitiesToRedisInternal(): Promise<void> {
    if (!this.redis) return;
    const [serviceAccounts, teams] = await Promise.all([
      this.repo.listServiceAccounts().catch(() => []),
      this.repo.listTeams().catch(() => []),
    ]);
    if (serviceAccounts.length === 0) return;
    const teamById = new Map(teams.map((t) => [t.teamId, t]));
    await this.runChunkedPipeline(
      serviceAccounts,
      (pipe, sa) => {
        const serialized = BudgetEngine.serializeServiceAccountIdentityForRedis(
          sa,
          teamById.get(sa.teamId) ?? null,
        );
        pipe.set(`agy:user_id:sa:${sa.saId}`, serialized);
        return 1;
      },
      'syncing service account identities',
    );
  }

  public async deleteUserIdentityFromRedis(
    user: Pick<User, 'userId' | 'email'>,
  ): Promise<void> {
    if (!this.redis || !this._redisConnected) return;
    const emailKey = `agy:user_email:${user.email.trim().toLowerCase()}`;
    const keys = [
      `agy:user_id:${user.userId}`,
      emailKey,
      `agy:policy:user:${user.userId}`,
      `agy:policy:user_daily:${user.userId}`,
    ];
    try {
      if (typeof this.redis.pipeline === 'function') {
        const pipe = this.redis.pipeline();
        for (const key of keys) {
          pipe.del(key);
        }
        const results = await pipe.exec();
        if (results) {
          for (const [cmdErr] of results) {
            if (cmdErr) throw cmdErr;
          }
        }
      } else {
        for (const key of keys) {
          await this.redis.del(key);
        }
      }
    } catch (err) {
      console.error(
        `[BudgetEngine] Failed to delete user identity '${user.userId}' from Redis:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private async syncAllUserIdentitiesToRedisInternal(): Promise<void> {
    if (!this.redis) return;
    const [users, policies, teams] = await Promise.all([
      this.repo.listUsers(),
      this.repo.listBudgetPolicies(),
      this.repo.listTeams(),
    ]);
    if (users.length === 0) return;
    const membershipsByUser = await this.repo
      .listMembershipsForUsers(users.map((u) => u.userId))
      .catch(() => new Map<string, UserTeamMembership[]>());
    const userPolicyById = new Map(
      policies.filter((p) => p.scopeType === 'user').map((p) => [p.scopeId, p]),
    );
    const teamById = new Map(teams.map((t) => [t.teamId, t]));
    await this.runChunkedPipeline(
      users,
      (pipe, user) => {
        const emailKey = `agy:user_email:${user.email.trim().toLowerCase()}`;
        const userIdKey = `agy:user_id:${user.userId}`;
        const team = teamById.get(user.teamId);
        const serialized = BudgetEngine.serializeUserIdentityForRedis(
          user,
          userPolicyById.get(user.userId),
          team?.expiresAt ?? null,
          team ? team.active : true,
          membershipsByUser.get(user.userId),
        );
        pipe.set(emailKey, serialized);
        pipe.set(userIdKey, serialized);
        return 2;
      },
      'syncing user identities',
    );
  }

  public async syncAllUserIdentitiesToRedis(): Promise<void> {
    if (!this.redis) return;
    try {
      await this.syncAllUserIdentitiesToRedisInternal();
    } catch (err) {
      console.error(
        '[BudgetEngine] syncAllUserIdentitiesToRedis failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * Reads real live Gateway budget threshold alerts pushed to Redis `agy:alerts:recent`
   * by `gateway/callbacks.py`, hydrated with persisted ack state from `agy:alerts:acked`.
   */
  public async listRecentRedisAlerts(limit = 50): Promise<BudgetAlertEvent[]> {
    if (!this.redis) return [];
    const safeLimit = Math.min(200, Math.max(1, Math.floor(limit)));
    try {
      const [rawItems, ackedIds] = await Promise.all([
        this.redis.lrange('agy:alerts:recent', 0, safeLimit - 1),
        this.redis.smembers('agy:alerts:acked'),
      ]);
      const ackedSet = new Set(ackedIds ?? []);
      const alerts: BudgetAlertEvent[] = [];
      for (const raw of rawItems ?? []) {
        try {
          const parsed = JSON.parse(raw) as Partial<BudgetAlertEvent>;
          if (!parsed || typeof parsed.alertId !== 'string' || !parsed.alertId) continue;
          alerts.push({
            alertId: parsed.alertId,
            eventTs: typeof parsed.eventTs === 'string' ? parsed.eventTs : new Date().toISOString(),
            scopeType: (parsed.scopeType as EnforcementScope) || 'user_monthly',
            scopeId: typeof parsed.scopeId === 'string' ? parsed.scopeId : '',
            scopeName: typeof parsed.scopeName === 'string' ? parsed.scopeName : parsed.scopeId || '',
            thresholdPct: Number(parsed.thresholdPct ?? 0),
            actualPct: Number(parsed.actualPct ?? 0),
            spendUsd: Number(parsed.spendUsd ?? 0),
            effectiveLimitUsd: Number(parsed.effectiveLimitUsd ?? 0),
            requestedModel: typeof parsed.requestedModel === 'string' ? parsed.requestedModel : '',
            actionTaken: (parsed.actionTaken as AlertActionTaken) || 'NOTIFY',
            userEmail: typeof parsed.userEmail === 'string' ? parsed.userEmail : null,
            acknowledged: Boolean(parsed.acknowledged) || ackedSet.has(parsed.alertId),
          });
        } catch {
          // Skip malformed entries
        }
      }
      return alerts;
    } catch (err) {
      console.error(
        '[BudgetEngine] Failed to read live Redis alerts:',
        err instanceof Error ? err.message : String(err),
      );
      return [];
    }
  }

  /**
   * Persists acknowledgement for a live Gateway Redis alert in `agy:alerts:acked` (90-day TTL).
   */
  public async acknowledgeRedisAlert(alertId: string): Promise<BudgetAlertEvent | null> {
    if (!this.redis || !alertId.trim()) return null;
    try {
      await this.redis.sadd('agy:alerts:acked', alertId);
      await this.redis.expire('agy:alerts:acked', 90 * 86_400);
      const recent = await this.listRecentRedisAlerts(200);
      const found = recent.find((a) => a.alertId === alertId);
      return found ? { ...found, acknowledged: true } : null;
    } catch (err) {
      console.error(
        `[BudgetEngine] Failed to acknowledge Redis alert '${alertId}':`,
        err instanceof Error ? err.message : String(err),
      );
      return null;
    }
  }

  /**
   * Returns live 5-scope budget snapshots for a user (merging Redis spend counters + SQL ledger).
   * When `priorSnapshots` is supplied, preserves `spendBeforeUsd`/`pctBefore` for before/after diffs.
   */
  public async getUserScopeSnapshots(
    user: User,
    priorSnapshots?: ScopeCheckSnapshot[],
    now: Date = new Date(),
  ): Promise<ScopeCheckSnapshot[]> {
    const [descriptors, redisSpendByScope] = await Promise.all([
      this.loadScopeDescriptors(user, now),
      this.getUserScopeRedisSpend(user, now),
    ]);
    const snapshots: ScopeCheckSnapshot[] = [];
    for (let i = 0; i < descriptors.length; i += 1) {
      const d = descriptors[i];
      const prior = priorSnapshots?.[i];
      const sqlMicro = await this.repo.getSingleScopeSpendMicroUsd(d.scope, d.scopeId, d.sinceIso);
      const spendMicro = Math.max(sqlMicro, redisSpendByScope.get(d.scope) ?? 0);
      const spendUsd = microUsdToUsd(spendMicro);
      // The Gateway skips a scope without a cap, so it is never near or over one. `limitUsd` is 0 then.
      const uncapped =
        !d.policy ||
        (d.scope === 'user_daily'
          ? d.policy.dailyUsdLimit === null || d.policy.dailyUsdLimit === undefined
          : Boolean(d.policy.monthlyUncapped));
      const pct = computeUtilizationPct(spendUsd, d.limitUsd, uncapped);
      snapshots.push({
        scope: d.scope,
        scopeId: d.scopeId,
        scopeName: d.scopeName,
        spendBeforeUsd: prior?.spendBeforeUsd ?? spendUsd,
        spendAfterUsd: spendUsd,
        effectiveLimitUsd: d.limitUsd,
        pctBefore: prior?.pctBefore ?? pct,
        pctAfter: pct,
        status: uncapped ? 'healthy' : computeBudgetStatus(pct, d.policy ?? DEFAULT_BUDGET_THRESHOLDS),
      });
    }
    return snapshots;
  }

  private async promotePendingBillingCycle(
    expectedEffectiveAt: string,
    fallbackDay: number,
    now: Date,
  ): Promise<number> {
    if (this._billingCyclePromoteInFlight) {
      return this._billingCyclePromoteInFlight;
    }
    this._billingCyclePromoteInFlight = (async () => {
      try {
        const run = async (): Promise<{
          activeDay: number;
          promoted: OpsSettings | null;
        }> => {
          const latest = await this.repo.getOpsSettings();
          const check = resolveEffectiveBillingCycleStartDay(latest, now);
          if (
            !check.shouldPromote ||
            latest.pendingBillingCycleEffectiveAt?.trim() !== expectedEffectiveAt
          ) {
            return { activeDay: check.billingCycleStartDay, promoted: null };
          }
          const saved = await this.repo.upsertOpsSettings({
            billingCycleStartDay: check.billingCycleStartDay,
            pendingBillingCycleStartDay: null,
            pendingBillingCycleEffectiveAt: null,
            updatedBy: 'system:billing-cycle-rollover',
          });
          return {
            activeDay: normalizeBillingCycleStartDay(
              saved.billingCycleStartDay ?? check.billingCycleStartDay,
            ),
            promoted: saved,
          };
        };
        const outcome =
          typeof this.repo.withTransaction === 'function'
            ? await this.repo.withTransaction(run)
            : await run();
        if (outcome.promoted) {
          await this.syncOpsSettingsToRedis(outcome.promoted);
        }
        return outcome.activeDay;
      } catch (err) {
        console.error(
          `[BudgetEngine] Failed to lazily promote pending billing cycle start day to ${fallbackDay}:`,
          err instanceof Error ? err.message : String(err),
        );
        return fallbackDay;
      } finally {
        this._billingCyclePromoteInFlight = null;
      }
    })();
    return this._billingCyclePromoteInFlight;
  }

  /**
   * Returns the active organization timezone and billing cycle start day used to derive
   * Redis spend period keys. Lazily promotes a scheduled `pendingBillingCycleStartDay` once
   * `pendingBillingCycleEffectiveAt <= now`.
   */
  public async getOrgPeriodConfig(now: Date = new Date()): Promise<{
    timeZone: string;
    billingCycleStartDay: number;
  }> {
    try {
      const ops = await this.repo.getOpsSettings();
      const timeZone = normalizeTimeZone(ops.defaultResetTimezone);
      this.lastOrgTimeZone = timeZone;
      const resolved = resolveEffectiveBillingCycleStartDay(ops, now);
      const billingCycleStartDay =
        resolved.shouldPromote && ops.pendingBillingCycleEffectiveAt?.trim()
          ? await this.promotePendingBillingCycle(
              ops.pendingBillingCycleEffectiveAt.trim(),
              resolved.billingCycleStartDay,
              now,
            )
          : resolved.billingCycleStartDay;
      return {
        timeZone,
        billingCycleStartDay,
      };
    } catch {
      return { timeZone: 'UTC', billingCycleStartDay: 1 };
    }
  }

  /**
   * Hydrates Redis spend counters from SQL, optional BigQuery FinOps rollup, and periodic
   * SQL counter snapshots, merging by maximum per key and writing monotonically via Lua so
   * warm-up never lowers a live counter updated by LiteLLM `callbacks.py`.
   *
   * When BigQuery FinOps is enabled and both BigQuery and the SQL snapshot read fail, throws
   * so the ready sync does not set `agy:bootstrap:policies_ready = '1'` against empty counters.
   */
  public async warmRedisSpendFromSql(now: Date = new Date()): Promise<void> {
    if (!this.redis) return;
    const { timeZone, billingCycleStartDay } = await this.getOrgPeriodConfig(now);
    const { dayKey, monthKey, monthStartIso, dayStartIso } = getPeriodKeys(
      now,
      timeZone,
      billingCycleStartDay,
    );

    const finOpsEnabled = Boolean(this.usageWarehouse?.isFinOpsEnabled);
    let bqFailed = false;
    let bqError: string | null = null;
    let snapFailed = false;
    let snapError: string | null = null;

    const [fromSql, fromBq, fromSnap] = await Promise.all([
      this.repo.getScopeSpendSummary({ monthStartIso, dayStartIso }),
      finOpsEnabled && this.usageWarehouse
        ? this.usageWarehouse
            .getScopeSpendSummary({ monthStartIso, dayStartIso })
            .catch((err): ScopeSpendRollup | null => {
              bqFailed = true;
              bqError = err instanceof Error ? err.message : String(err);
              return null;
            })
        : Promise.resolve<ScopeSpendRollup | null>(null),
      this.repo
        .listBudgetCounterSnapshots({ dayKey, monthKey })
        .catch((err): BudgetCounterSnapshotEntry[] | null => {
          snapFailed = true;
          snapError = err instanceof Error ? err.message : String(err);
          return null;
        }),
    ]);

    if (finOpsEnabled && bqFailed && snapFailed) {
      this._spendWarmFailed = true;
      console.error(
        JSON.stringify({
          severity: 'ERROR',
          event: 'budget_spend_warm_failed',
          dayKey,
          monthKey,
          bqError,
          snapError,
        }),
      );
      throw new Error(
        `Failed to warm Redis spend counters: BigQuery (${bqError}) and snapshot (${snapError}) both failed`,
      );
    }

    if (finOpsEnabled && bqFailed) {
      console.warn(
        JSON.stringify({
          severity: 'WARNING',
          event: 'budget_spend_warm_bq_fallback',
          dayKey,
          monthKey,
          bqError,
          snapshotCounters: fromSnap?.length ?? 0,
        }),
      );
    } else if (snapFailed) {
      console.warn(
        JSON.stringify({
          severity: 'WARNING',
          event: 'budget_spend_warm_snapshot_failed',
          dayKey,
          monthKey,
          snapError,
          finOpsEnabled,
        }),
      );
    }

    const merged = new Map<
      string,
      { micro: number; ttl: number; scopeType: BudgetCounterSnapshotScopeType }
    >();
    const upsertMerged = (
      key: string,
      rawMicro: number,
      ttl: number,
      scopeType: BudgetCounterSnapshotScopeType,
    ): boolean => {
      const rounded = Math.round(rawMicro);
      if (!Number.isFinite(rounded) || rounded <= 0) return false;
      const prev = merged.get(key);
      if (!prev) {
        merged.set(key, { micro: rounded, ttl, scopeType });
      } else {
        merged.set(key, {
          micro: Math.max(prev.micro, rounded),
          ttl: Math.max(prev.ttl, ttl),
          scopeType: prev.scopeType,
        });
      }
      return true;
    };

    const mergeRollup = (rollup: ScopeSpendRollup): number => {
      let count = 0;
      for (const [userId, micro] of rollup.dailyByUser.entries()) {
        if (
          userId &&
          upsertMerged(
            `agy:spend:user_daily:${userId}:${dayKey}`,
            micro,
            DAILY_SPEND_TTL_SECONDS,
            'user_daily',
          )
        ) {
          count += 1;
        }
      }
      for (const [userId, agg] of rollup.monthlyByUser.entries()) {
        if (
          userId &&
          upsertMerged(
            `agy:spend:user_monthly:${userId}:${monthKey}`,
            agg.spendMicroUsd,
            MONTHLY_SPEND_TTL_SECONDS,
            'user_monthly',
          )
        ) {
          count += 1;
        }
      }
      for (const [teamId, agg] of rollup.monthlyByTeam.entries()) {
        if (
          teamId &&
          upsertMerged(
            `agy:spend:team_monthly:${teamId}:${monthKey}`,
            agg.spendMicroUsd,
            MONTHLY_SPEND_TTL_SECONDS,
            'team_monthly',
          )
        ) {
          count += 1;
        }
      }
      for (const [buId, agg] of rollup.monthlyByBu.entries()) {
        if (
          buId &&
          upsertMerged(
            `agy:spend:bu_monthly:${buId}:${monthKey}`,
            agg.spendMicroUsd,
            MONTHLY_SPEND_TTL_SECONDS,
            'bu_monthly',
          )
        ) {
          count += 1;
        }
      }
      for (const [orgId, agg] of rollup.monthlyByOrg.entries()) {
        if (
          orgId &&
          upsertMerged(
            `agy:spend:org_monthly:${orgId}:${monthKey}`,
            agg.spendMicroUsd,
            MONTHLY_SPEND_TTL_SECONDS,
            'org_monthly',
          )
        ) {
          count += 1;
        }
      }
      return count;
    };

    const sqlCounters = mergeRollup(fromSql);
    const bqCounters = fromBq ? mergeRollup(fromBq) : 0;
    let snapshotCounters = 0;
    if (fromSnap) {
      for (const entry of fromSnap) {
        if (!entry.redisKey || !entry.redisKey.startsWith('agy:spend:')) continue;
        const expectedPeriod = entry.scopeType === 'user_daily' ? dayKey : monthKey;
        if (entry.periodKey !== expectedPeriod) continue;
        const ttl =
          entry.scopeType === 'user_daily' ? DAILY_SPEND_TTL_SECONDS : MONTHLY_SPEND_TTL_SECONDS;
        if (upsertMerged(entry.redisKey, entry.spendMicroUsd, ttl, entry.scopeType)) {
          snapshotCounters += 1;
        }
      }
    }

    const spendOps = Array.from(merged.entries()).map(([key, entry]) => ({
      key,
      micro: entry.micro,
      ttl: entry.ttl,
      scopeType: entry.scopeType,
    }));

    let updatedCount = 0;
    if (spendOps.length > 0) {
      if (typeof this.redis.eval === 'function') {
        const samplePipe =
          typeof this.redis.pipeline === 'function' ? this.redis.pipeline() : null;
        if (samplePipe && typeof samplePipe.eval === 'function') {
          let pipe = samplePipe;
          let ops = 0;
          const flush = async (): Promise<void> => {
            if (ops === 0) return;
            const results = await pipe.exec();
            if (!results) {
              throw new Error('Redis pipeline returned null while warming spend counters');
            }
            for (const [cmdErr, value] of results) {
              if (cmdErr) throw cmdErr;
              if (Number(value) === 1) updatedCount += 1;
            }
            pipe = this.redis!.pipeline();
            ops = 0;
          };
          for (const op of spendOps) {
            pipe.eval(SET_SPEND_IF_HIGHER_LUA, 1, op.key, String(op.micro), String(op.ttl));
            ops += 1;
            if (ops >= REDIS_PIPELINE_CHUNK_SIZE) {
              await flush();
            }
          }
          await flush();
        } else {
          for (const op of spendOps) {
            const res = await this.redis.eval(
              SET_SPEND_IF_HIGHER_LUA,
              1,
              op.key,
              String(op.micro),
              String(op.ttl),
            );
            if (Number(res) === 1) updatedCount += 1;
          }
        }
      } else if (typeof this.redis.get === 'function' && typeof this.redis.set === 'function') {
        for (const op of spendOps) {
          const current = parseRedisMicroUsd(await this.redis.get(op.key));
          if (op.micro > current) {
            await this.redis.set(op.key, String(op.micro), 'EX', op.ttl);
            updatedCount += 1;
          }
        }
      } else if (typeof this.redis.pipeline === 'function') {
        // Fallback for minimal test mocks exposing only `pipeline().set().exec()`.
        await this.runChunkedPipeline(
          spendOps,
          (pipe, op) => {
            pipe.set(op.key, String(op.micro), 'EX', op.ttl, 'NX');
            return 1;
          },
          'warming spend counters from SQL',
        );
        updatedCount = spendOps.length;
      }
    }

    this._spendWarmFailed = false;

    let totalOrgMonthlyMicroUsd = 0;
    let totalUserMonthlyMicroUsd = 0;
    let totalUserDailyMicroUsd = 0;
    for (const op of spendOps) {
      if (op.scopeType === 'org_monthly') totalOrgMonthlyMicroUsd += op.micro;
      else if (op.scopeType === 'user_monthly') totalUserMonthlyMicroUsd += op.micro;
      else if (op.scopeType === 'user_daily') totalUserDailyMicroUsd += op.micro;
    }

    console.log(
      JSON.stringify({
        severity: 'INFO',
        event: 'budget_spend_warmed',
        dayKey,
        monthKey,
        sqlCounters,
        bqCounters,
        snapshotCounters,
        mergedCounters: spendOps.length,
        updatedCount,
        totalOrgMonthlyMicroUsd,
        totalUserMonthlyMicroUsd,
        totalUserDailyMicroUsd,
        bqFailed,
        snapFailed,
      }),
    );
  }

  /**
   * Batched `MGET` snapshot of live Redis spend & inflight counters across Org/BU/Team/User
   * scopes so Admin Console & `/api/v1/portal/me` accurately reflect real LiteLLM traffic.
   */
  public async getLiveRedisSpendSnapshot(
    scopes: {
      orgIds: string[];
      buIds: string[];
      teamIds: string[];
      userIds: string[];
    },
    now: Date = new Date(),
  ): Promise<LiveRedisSpendSnapshot> {
    const snap = emptyLiveRedisSnapshot();
    if (!this.redis) return snap;

    const { timeZone, billingCycleStartDay } = await this.getOrgPeriodConfig(now);
    const { dayKey, monthKey } = getPeriodKeys(now, timeZone, billingCycleStartDay);

    type EntryTarget = {
      key: string;
      map: Map<string, number>;
      id: string;
    };
    const entries: EntryTarget[] = [];

    for (const id of scopes.userIds) {
      entries.push(
        { key: `agy:spend:user_monthly:${id}:${monthKey}`, map: snap.monthlyByUser, id },
        { key: `agy:spend:user_daily:${id}:${dayKey}`, map: snap.dailyByUser, id },
        { key: `agy:inflight:user_monthly:${id}:${monthKey}`, map: snap.inflightMonthlyByUser, id },
        { key: `agy:inflight:user_daily:${id}:${dayKey}`, map: snap.inflightDailyByUser, id },
      );
    }
    for (const id of scopes.teamIds) {
      entries.push(
        { key: `agy:spend:team_monthly:${id}:${monthKey}`, map: snap.monthlyByTeam, id },
        { key: `agy:inflight:team_monthly:${id}:${monthKey}`, map: snap.inflightMonthlyByTeam, id },
      );
    }
    for (const id of scopes.buIds) {
      entries.push(
        { key: `agy:spend:bu_monthly:${id}:${monthKey}`, map: snap.monthlyByBu, id },
        { key: `agy:inflight:bu_monthly:${id}:${monthKey}`, map: snap.inflightMonthlyByBu, id },
      );
    }
    for (const id of scopes.orgIds) {
      entries.push(
        { key: `agy:spend:org_monthly:${id}:${monthKey}`, map: snap.monthlyByOrg, id },
        { key: `agy:inflight:org_monthly:${id}:${monthKey}`, map: snap.inflightMonthlyByOrg, id },
      );
    }

    if (entries.length === 0) return snap;

    try {
      const CHUNK_SIZE = 500;
      for (let i = 0; i < entries.length; i += CHUNK_SIZE) {
        const chunk = entries.slice(i, i + CHUNK_SIZE);
        const values = await this.redis.mget(...chunk.map((e) => e.key));
        for (let j = 0; j < chunk.length; j += 1) {
          const micro = parseRedisMicroUsd(values[j]);
          if (micro > 0) {
            chunk[j].map.set(chunk[j].id, micro);
          }
        }
      }
    } catch (err) {
      console.error(
        '[BudgetEngine] Failed to fetch live Redis spend snapshot (falling back to SQL):',
        err instanceof Error ? err.message : String(err),
      );
    }

    return snap;
  }

  private async getUserScopeRedisSpend(
    user: User,
    now: Date,
  ): Promise<Map<EnforcementScope, number>> {
    const map = new Map<EnforcementScope, number>();
    if (!this.redis) return map;
    const { timeZone, billingCycleStartDay } = await this.getOrgPeriodConfig(now);
    const { dayKey, monthKey } = getPeriodKeys(now, timeZone, billingCycleStartDay);
    const tuples: Array<[EnforcementScope, string]> = [
      ['user_daily', `agy:spend:user_daily:${user.userId}:${dayKey}`],
      ['user_monthly', `agy:spend:user_monthly:${user.userId}:${monthKey}`],
      ['team_monthly', `agy:spend:team_monthly:${user.teamId}:${monthKey}`],
      ['bu_monthly', `agy:spend:bu_monthly:${user.buId}:${monthKey}`],
      ['org_monthly', `agy:spend:org_monthly:${user.orgId}:${monthKey}`],
    ];
    try {
      const values = await this.redis.mget(...tuples.map(([, k]) => k));
      for (let i = 0; i < tuples.length; i += 1) {
        const micro = parseRedisMicroUsd(values[i]);
        if (micro > 0) {
          map.set(tuples[i][0], micro);
        }
      }
    } catch {
      // Fall back to SQL values when live read fails
    }
    return map;
  }

  private resolveDowngradeTarget(
    requestedModel: string,
    triggeredPolicy: BudgetPolicy | null,
    catalog: ModelCatalogEntry[],
    defaultDowngradeModelId?: string | null,
  ): string | null {
    const resolved = resolveModelAlias(requestedModel);
    const policyMap = triggeredPolicy?.downgradeMap;
    const defaultTarget = DEFAULT_DOWNGRADE_MAP[resolved];
    const sourceEntry = catalog.find(
      (m) => m.modelId === resolved || resolveModelAlias(m.modelId) === resolved,
    );

    const isSelectableTarget = (
      candidate: string | null | undefined,
      enforceCostGuard = false,
    ): candidate is string => {
      if (!candidate || candidate === NO_DOWNGRADE_SENTINEL || candidate === resolved) {
        return false;
      }
      const targetEntry = catalog.find(
        (m) => m.modelId === candidate || resolveModelAlias(m.modelId) === candidate,
      );
      if (!targetEntry) {
        return catalog.length === 0;
      }
      if (!isModelSelectableForRouting(targetEntry)) {
        return false;
      }
      if (enforceCostGuard && sourceEntry) {
        const strictlyCheaper =
          targetEntry.outputUsdPer1m < sourceEntry.outputUsdPer1m ||
          (targetEntry.outputUsdPer1m === sourceEntry.outputUsdPer1m &&
            targetEntry.inputUsdPer1m < sourceEntry.inputUsdPer1m);
        if (!strictlyCheaper) return false;
      }
      return true;
    };

    // 1. Honor explicit custom policy override if different from default AND target is selectable
    if (policyMap && policyMap[resolved] && policyMap[resolved] !== defaultTarget) {
      return isSelectableTarget(policyMap[resolved]) ? policyMap[resolved] : null;
    }

    // 2. Honor explicit per-model catalog downgrade target:
    //    - '__none__' explicitly disables downgrade for this model.
    //    - Non-empty ID uses that target if selectable.
    //    - null/"" falls through to org defaultDowngradeModelId (never silently bypassing global default!).
    if (sourceEntry) {
      const explicitTarget = sourceEntry.downgradeTargetModelId?.trim() || null;
      if (explicitTarget === NO_DOWNGRADE_SENTINEL) {
        return null;
      }
      if (explicitTarget) {
        return isSelectableTarget(explicitTarget) ? explicitTarget : null;
      }
    }

    // 3. Honor org-configured defaultDowngradeModelId with cost-direction guard
    const orgDefault = defaultDowngradeModelId?.trim() || null;
    if (orgDefault) {
      return isSelectableTarget(orgDefault, true) ? orgDefault : null;
    }

    // 4. Fallback to policy map or static default map (only if selectable and not upgrading cost)
    const fallback = policyMap?.[resolved] ?? defaultTarget ?? null;
    return isSelectableTarget(fallback, true) ? fallback : null;
  }

  private async loadScopeDescriptors(
    user: User,
    now: Date,
    tzOverride?: string,
    billingCycleStartDayOverride?: number,
  ): Promise<ScopeDescriptor[]> {
    const periodCfg =
      tzOverride !== undefined && billingCycleStartDayOverride !== undefined
        ? {
            timeZone: normalizeTimeZone(tzOverride),
            billingCycleStartDay: normalizeBillingCycleStartDay(billingCycleStartDayOverride),
          }
        : await this.getOrgPeriodConfig(now);
    const tz = tzOverride !== undefined ? normalizeTimeZone(tzOverride) : periodCfg.timeZone;
    const cycleDay =
      billingCycleStartDayOverride !== undefined
        ? normalizeBillingCycleStartDay(billingCycleStartDayOverride)
        : periodCfg.billingCycleStartDay;
    const { dayKey, monthKey, dayStartIso, monthStartIso } = getPeriodKeys(now, tz, cycleDay);

    const [userPolicy, teamPolicy, buPolicy, orgPolicy, team, bu, org] = await Promise.all([
      this.repo.getBudgetPolicy('user', user.userId),
      this.repo.getBudgetPolicy('team', user.teamId),
      this.repo.getBudgetPolicy('bu', user.buId),
      this.repo.getBudgetPolicy('org', user.orgId),
      this.repo.getTeam(user.teamId),
      this.repo.getBusinessUnit(user.buId),
      this.repo.getOrganization(user.orgId),
    ]);

    const activeDailyTopup = userPolicy
      ? computeDailyActiveTopup(userPolicy, now.getTime()).sumUsd
      : 0;
    const hasExplicitDailyCap =
      userPolicy?.dailyUsdLimit !== null &&
      userPolicy?.dailyUsdLimit !== undefined &&
      userPolicy.dailyUsdLimit >= 0;
    const userDailyLimit = hasExplicitDailyCap
      ? Number((userPolicy!.dailyUsdLimit! + activeDailyTopup).toFixed(6))
      : 0;
    const userMonthlyLimit = userPolicy ? computeEffectiveLimitUsd(userPolicy, now) : 0;
    const teamMonthlyLimit = teamPolicy ? computeEffectiveLimitUsd(teamPolicy, now) : 0;
    const buMonthlyLimit = buPolicy ? computeEffectiveLimitUsd(buPolicy, now) : 0;
    const orgMonthlyLimit = orgPolicy ? computeEffectiveLimitUsd(orgPolicy, now) : 0;

    return [
      {
        scope: 'user_daily',
        scopeType: 'user',
        scopeId: user.userId,
        scopeName: `${user.displayName} (Daily Guardrail)`,
        period: dayKey,
        sinceIso: dayStartIso,
        policy: userPolicy,
        isUncapped: !hasExplicitDailyCap,
        limitUsd: userDailyLimit,
        limitMicroUsd: usdToMicroUsd(userDailyLimit),
      },
      {
        scope: 'user_monthly',
        scopeType: 'user',
        scopeId: user.userId,
        scopeName: `${user.displayName} (${user.email})`,
        period: monthKey,
        sinceIso: monthStartIso,
        policy: userPolicy,
        isUncapped: !userPolicy || Boolean(userPolicy.monthlyUncapped),
        limitUsd: userMonthlyLimit,
        limitMicroUsd: usdToMicroUsd(userMonthlyLimit),
      },
      {
        scope: 'team_monthly',
        scopeType: 'team',
        scopeId: user.teamId,
        scopeName: team?.name ?? user.teamId,
        period: monthKey,
        sinceIso: monthStartIso,
        policy: teamPolicy,
        isUncapped: !teamPolicy || Boolean(teamPolicy.monthlyUncapped),
        limitUsd: teamMonthlyLimit,
        limitMicroUsd: usdToMicroUsd(teamMonthlyLimit),
      },
      {
        scope: 'bu_monthly',
        scopeType: 'bu',
        scopeId: user.buId,
        scopeName: bu?.name ?? user.buId,
        period: monthKey,
        sinceIso: monthStartIso,
        policy: buPolicy,
        isUncapped: !buPolicy || Boolean(buPolicy.monthlyUncapped),
        limitUsd: buMonthlyLimit,
        limitMicroUsd: usdToMicroUsd(buMonthlyLimit),
      },
      {
        scope: 'org_monthly',
        scopeType: 'org',
        scopeId: user.orgId,
        scopeName: org?.name ?? user.orgId,
        period: monthKey,
        sinceIso: monthStartIso,
        policy: orgPolicy,
        isUncapped: !orgPolicy || Boolean(orgPolicy.monthlyUncapped),
        limitUsd: orgMonthlyLimit,
        limitMicroUsd: usdToMicroUsd(orgMonthlyLimit),
      },
    ];
  }

  private async emitAlertsForScope(params: {
    desc: ScopeDescriptor;
    pct: number;
    spendUsd: number;
    requestedModel: string;
    userEmail: string;
    nowIso: string;
  }): Promise<BudgetAlertEvent[]> {
    const policy = params.desc.policy;
    const alert1 = policy?.alertPct1 ?? DEFAULT_BUDGET_THRESHOLDS.alertPct1;
    const alert2 = policy?.alertPct2 ?? DEFAULT_BUDGET_THRESHOLDS.alertPct2;
    const downgradePct = policy?.downgradePct ?? DEFAULT_BUDGET_THRESHOLDS.downgradePct;
    const hardStopPct = policy?.hardStopPct ?? DEFAULT_BUDGET_THRESHOLDS.hardStopPct;

    const thresholds: Array<{ pct: number; action: AlertActionTaken }> = [
      { pct: alert1, action: 'NOTIFY' },
      { pct: alert2, action: 'NOTIFY' },
      { pct: downgradePct, action: 'DOWNGRADE' },
      { pct: hardStopPct, action: 'BLOCK' },
    ];

    // Deduplicate identical threshold numbers if a policy sets e.g. alert2 == downgrade
    const seen = new Set<number>();
    const emitted: BudgetAlertEvent[] = [];

    for (const th of thresholds) {
      if (seen.has(th.pct)) continue;
      seen.add(th.pct);
      if (params.pct >= th.pct) {
        const dedupKey = buildBudgetAlertDedupKey(
          params.desc.scope,
          params.desc.scopeId,
          params.desc.period,
          params.desc.limitMicroUsd,
          th.pct,
        );
        const alert: BudgetAlertEvent = {
          alertId: `alt-${crypto.randomUUID().slice(0, 12)}`,
          eventTs: params.nowIso,
          scopeType: params.desc.scope,
          scopeId: params.desc.scopeId,
          scopeName: params.desc.scopeName,
          thresholdPct: th.pct,
          actualPct: Number(params.pct.toFixed(1)),
          spendUsd: Number(params.spendUsd.toFixed(4)),
          effectiveLimitUsd: Number(params.desc.limitUsd.toFixed(4)),
          requestedModel: params.requestedModel,
          actionTaken: th.action,
          userEmail: params.userEmail,
          acknowledged: false,
        };
        const inserted = await this.repo.recordBudgetAlertIfNew(dedupKey, alert);
        if (inserted) {
          emitted.push(inserted);
        }
      }
    }
    return emitted;
  }

  private buildRedisScopeKeys(
    user: User,
    now: Date,
    tz = 'UTC',
    billingCycleStartDay = 1,
  ): { keys: string[]; labels: EnforcementScope[]; tags: string[] } {
    const { dayKey: day, monthKey: month } = getPeriodKeys(now, tz, billingCycleStartDay);
    const tuples: Array<[EnforcementScope, string, string]> = [
      ['user_daily', `${user.userId}:${day}`, `user_daily:${user.userId}`],
      ['user_monthly', `${user.userId}:${month}`, `user:${user.userId}`],
      ['team_monthly', `${user.teamId}:${month}`, `team:${user.teamId}`],
      ['bu_monthly', `${user.buId}:${month}`, `bu:${user.buId}`],
      ['org_monthly', `${user.orgId}:${month}`, `org:${user.orgId}`],
    ];
    const keys: string[] = [];
    const labels: EnforcementScope[] = [];
    const tags: string[] = [];
    for (const [label, tag, policySuffix] of tuples) {
      keys.push(
        `agy:spend:${label}:${tag}`,
        `agy:inflight:${label}:${tag}`,
        `agy:policy:${policySuffix}`,
      );
      labels.push(label);
      tags.push(tag);
    }
    return { keys, labels, tags };
  }

  private async evalLua(keys: string[], args: string[]): Promise<unknown[]> {
    if (!this.redis) throw new Error('Redis client not initialized');
    if (!this.luaSha) {
      this.luaSha = String(await this.redis.script('LOAD', this.luaSource));
    }
    try {
      return (await this.redis.evalsha(this.luaSha, keys.length, ...keys, ...args)) as unknown[];
    } catch (err) {
      if (err instanceof Error && err.message.includes('NOSCRIPT')) {
        this.luaSha = String(await this.redis.script('LOAD', this.luaSource));
        return (await this.redis.evalsha(this.luaSha, keys.length, ...keys, ...args)) as unknown[];
      }
      throw err;
    }
  }

  public async checkAndReserve(input: BudgetCheckInput): Promise<BudgetReservationContext> {
    return this.runSerialized(async () => {
      const now = input.now ?? new Date();
      const nowIso = now.toISOString();
      const requestId = input.requestId?.trim() || crypto.randomUUID();
      const resolvedModel = resolveModelAlias(input.requestedModel);
      const estMicro = Math.max(0, Math.round(input.estReserveMicroUsd));
      const [opsSettings, catalog] = await Promise.all([
        this.repo.getOpsSettings(),
        this.repo.listModels(),
      ]);
      const orgTz = normalizeTimeZone(opsSettings.defaultResetTimezone);
      const billingCycle = resolveEffectiveBillingCycleStartDay(opsSettings, now);
      const billingCycleStartDay =
        billingCycle.shouldPromote && opsSettings.pendingBillingCycleEffectiveAt?.trim()
          ? await this.promotePendingBillingCycle(
              opsSettings.pendingBillingCycleEffectiveAt.trim(),
              billingCycle.billingCycleStartDay,
              now,
            )
          : billingCycle.billingCycleStartDay;
      const descriptors = await this.loadScopeDescriptors(
        input.user,
        now,
        orgTz,
        billingCycleStartDay,
      );

      // Fetch live DB spend for every scope
      const spendByScope = new Map<EnforcementScope, number>();
      for (const d of descriptors) {
        const spend = await this.repo.getSingleScopeSpendMicroUsd(d.scope, d.scopeId, d.sinceIso);
        spendByScope.set(d.scope, spend);
      }

      let action: BudgetDecision = 'ALLOW';
      let triggeredScope: EnforcementScope | null = null;
      let triggeredPolicy: BudgetPolicy | null = null;
      let highestPct = 0;
      let usedRedis = false;
      let rateLimitReason: string | null = null;
      let retryAfterSec: number | null = null;
      const alertsEmitted: BudgetAlertEvent[] = [];
      const scopesBefore: ScopeCheckSnapshot[] = [];

      if (this.redis) {
        try {
          const { keys, labels, tags } = this.buildRedisScopeKeys(
            input.user,
            now,
            orgTz,
            billingCycleStartDay,
          );
          const [luaRes, redisSpendByScope] = await Promise.all([
            this.evalLua(keys, [
              'CHECK_AND_RESERVE',
              formatMicroUsdInteger(estMicro),
              String(Math.floor(now.getTime() / 1000)),
              'agy:alerted',
              ...labels,
              ...tags,
              requestId,
            ]),
            this.getUserScopeRedisSpend(input.user, now),
          ]);
          usedRedis = true;
          action = String(luaRes[0]) as BudgetDecision;
          const trigStr = String(luaRes[1] ?? '');
          triggeredScope = trigStr ? (trigStr as EnforcementScope) : null;
          highestPct = Number(luaRes[2] ?? 0);
          const descMatch = descriptors.find((d) => d.scope === triggeredScope);
          triggeredPolicy = descMatch?.policy ?? null;
          const luaRateLimitReason =
            luaRes.length >= 6 &&
            [
              'RATE_LIMIT_RPM',
              'RATE_LIMIT_TPM',
              'RATE_LIMIT_CONCURRENCY',
              'BUDGET_RESERVED_IN_FLIGHT',
            ].includes(String(luaRes[5] ?? ''))
              ? String(luaRes[5])
              : '';
          if (luaRateLimitReason) {
            rateLimitReason = luaRateLimitReason;
            const rawRetryAfter = luaRes.length >= 7 ? Number(luaRes[6]) : Number.NaN;
            retryAfterSec =
              Number.isFinite(rawRetryAfter) && rawRetryAfter > 0
                ? Math.max(1, Math.round(rawRetryAfter))
                : luaRateLimitReason === 'BUDGET_RESERVED_IN_FLIGHT' ||
                    luaRateLimitReason === 'RATE_LIMIT_CONCURRENCY'
                  ? 5
                  : null;
          }
          if (
            !luaRateLimitReason &&
            triggeredPolicy?.enforcementMode === 'shadow' &&
            (action === 'BLOCK' || action === 'DOWNGRADE')
          ) {
            action = 'ALLOW';
          }

          // Build scope snapshots merging live Redis counters with SQL ledger
          for (const d of descriptors) {
            const sqlSpendMicro = spendByScope.get(d.scope) ?? 0;
            const redisSpendMicro = redisSpendByScope.get(d.scope) ?? 0;
            const spendMicro = Math.max(sqlSpendMicro, redisSpendMicro);
            const spendUsd = microUsdToUsd(spendMicro);
            const pctBefore = computeUtilizationPct(spendUsd, d.limitUsd, d.isUncapped);
            scopesBefore.push({
              scope: d.scope,
              scopeId: d.scopeId,
              scopeName: d.scopeName,
              spendBeforeUsd: spendUsd,
              spendAfterUsd: spendUsd,
              effectiveLimitUsd: d.limitUsd,
              pctBefore,
              pctAfter: pctBefore,
              status: computeBudgetStatus(pctBefore, {
                ...(d.policy ?? DEFAULT_BUDGET_THRESHOLDS),
                monthlyUncapped: d.isUncapped,
              }),
            });
            if (
              !luaRateLimitReason &&
              !d.isUncapped &&
              d.limitMicroUsd > 0 &&
              (action !== 'BLOCK' || d.scope === triggeredScope)
            ) {
              const newlyEmitted = await this.emitAlertsForScope({
                desc: d,
                pct: pctBefore,
                spendUsd,
                requestedModel: resolvedModel,
                userEmail: input.user.email,
                nowIso,
              });
              alertsEmitted.push(...newlyEmitted);
            }
          }
        } catch (err) {
          if (opsSettings.failClosedOnRedisError) {
            throw new BudgetServiceUnavailableError(
              `Enterprise AI budget engine unavailable (fail-closed): ${err instanceof Error ? err.message : 'Redis error'}`,
            );
          }
          // Fail-open fallback to local evaluation below
          usedRedis = false;
        }
      }

      if (!usedRedis) {
        // Local atomic 5-scope check matching redis_budget.lua semantics
        const deferredLocalAlerts: Array<{
          desc: ScopeDescriptor;
          pct: number;
          spendUsd: number;
        }> = [];
        let inflightBlockScope: EnforcementScope | null = null;
        let inflightBlockPolicy: BudgetPolicy | null = null;
        for (const d of descriptors) {
          const spendMicro = spendByScope.get(d.scope) ?? 0;
          const inflightMicro = this.localInflight.get(this.inflightKey(d.scope, d.scopeId, d.period)) ?? 0;
          const spendUsd = microUsdToUsd(spendMicro);
          const pctBefore = computeUtilizationPct(spendUsd, d.limitUsd, d.isUncapped);

          scopesBefore.push({
            scope: d.scope,
            scopeId: d.scopeId,
            scopeName: d.scopeName,
            spendBeforeUsd: spendUsd,
            spendAfterUsd: spendUsd,
            effectiveLimitUsd: d.limitUsd,
            pctBefore,
            pctAfter: pctBefore,
            status: computeBudgetStatus(pctBefore, {
              ...(d.policy ?? DEFAULT_BUDGET_THRESHOLDS),
              monthlyUncapped: d.isUncapped,
            }),
          });

          if (d.isUncapped) {
            continue;
          }

          const isExplicitDailyZero =
            d.scope === 'user_daily' &&
            d.policy !== null &&
            d.policy.dailyUsdLimit !== null &&
            d.policy.dailyUsdLimit === 0 &&
            d.limitMicroUsd <= 0;
          const isExplicitMonthlyZero =
            d.scope !== 'user_daily' &&
            d.policy !== null &&
            !d.policy.monthlyUncapped &&
            d.limitMicroUsd <= 0;

          if (!isExplicitDailyZero && !isExplicitMonthlyZero && d.limitMicroUsd <= 0) {
            continue;
          }

          const policy = d.policy;
          const downgradePct = policy?.downgradePct ?? DEFAULT_BUDGET_THRESHOLDS.downgradePct;
          const hardStopPct = policy?.hardStopPct ?? DEFAULT_BUDGET_THRESHOLDS.hardStopPct;
          const settledPct = d.limitMicroUsd > 0 ? pctBefore : Math.max(100, hardStopPct);
          if (settledPct > highestPct) {
            highestPct = Number(settledPct.toFixed(1));
          }

          deferredLocalAlerts.push({
            desc: d,
            pct: settledPct,
            spendUsd,
          });

          const projectedMicro = spendMicro + inflightMicro + estMicro;
          const isSettledExhausted = d.limitMicroUsd <= 0 || settledPct >= hardStopPct;
          const hardStopMicro =
            hardStopPct === 100
              ? d.limitMicroUsd
              : Math.floor((d.limitMicroUsd * hardStopPct) / 100);
          const isOverHardStop = !isSettledExhausted && projectedMicro > hardStopMicro;
          const isInflightBlocked =
            isOverHardStop && inflightMicro > 0 && spendMicro + estMicro <= hardStopMicro;

          const isShadowMode = policy?.enforcementMode === 'shadow';
          if (!isShadowMode) {
            if (
              (isSettledExhausted || (isOverHardStop && !isInflightBlocked)) &&
              action !== 'BLOCK'
            ) {
              action = 'BLOCK';
              triggeredScope = d.scope;
              triggeredPolicy = policy;
            } else if (isInflightBlocked) {
              if (!inflightBlockScope) {
                inflightBlockScope = d.scope;
                inflightBlockPolicy = policy;
              }
            } else if (settledPct >= downgradePct && action === 'ALLOW') {
              action = 'DOWNGRADE';
              triggeredScope = d.scope;
              triggeredPolicy = policy;
            }
          }
        }

        if (action !== 'BLOCK' && inflightBlockScope) {
          action = 'BLOCK';
          triggeredScope = inflightBlockScope;
          triggeredPolicy = inflightBlockPolicy;
          rateLimitReason = 'BUDGET_RESERVED_IN_FLIGHT';
          retryAfterSec = 5;
        }

        if (!rateLimitReason) {
          for (const candidate of deferredLocalAlerts) {
            if (action === 'BLOCK' && candidate.desc.scope !== triggeredScope) {
              continue;
            }
            const newlyEmitted = await this.emitAlertsForScope({
              desc: candidate.desc,
              pct: candidate.pct,
              spendUsd: candidate.spendUsd,
              requestedModel: resolvedModel,
              userEmail: input.user.email,
              nowIso,
            });
            alertsEmitted.push(...newlyEmitted);
          }
        }

        // Reserve estimated cost atomically across all 5 inflight counters if admitted
        if (action !== 'BLOCK' && estMicro > 0) {
          for (const d of descriptors) {
            const key = this.inflightKey(d.scope, d.scopeId, d.period);
            this.localInflight.set(key, (this.localInflight.get(key) ?? 0) + estMicro);
          }
        }
      }

      // Apply 90% auto-downgrade using live Model Catalog + policy map
      let servedModel = resolvedModel;
      let wasDowngraded = false;
      if (action === 'DOWNGRADE') {
        if (!opsSettings.autoDowngradeEnabled) {
          action = 'ALLOW';
        } else {
          const downgradeTarget = this.resolveDowngradeTarget(
            resolvedModel,
            triggeredPolicy,
            catalog,
            opsSettings.defaultDowngradeModelId ?? null,
          );
          if (downgradeTarget) {
            servedModel = downgradeTarget;
            wasDowngraded = true;
          } else {
            // Already on Flash / Flash-Lite (no cheaper downgrade target)
            action = 'ALLOW';
          }
        }
      }

      return {
        user: input.user,
        now,
        requestId,
        reservedMicroUsd: action === 'BLOCK' ? 0 : estMicro,
        requestedModel: resolvedModel,
        servedModel,
        wasDowngraded,
        action,
        triggeredScope,
        highestPct,
        scopesBefore,
        alertsEmitted,
        usedRedis,
        ...(rateLimitReason ? { rateLimitReason, retryAfterSec } : {}),
      };
    });
  }

  /**
   * Releases inflight reservation across all 5 scopes, settles actual cost to Redis (if active),
   * emits any newly crossed post-settlement alerts, and returns updated 5-scope snapshots.
   */
  public async settle(
    ctx: BudgetReservationContext,
    actualCostMicroUsd: number,
  ): Promise<{ scopesAfter: ScopeCheckSnapshot[]; additionalAlerts: BudgetAlertEvent[] }> {
    return this.runSerialized(async () => {
      const actualMicro = Math.max(0, Math.round(actualCostMicroUsd));
      const { timeZone: orgTz, billingCycleStartDay } = await this.getOrgPeriodConfig(ctx.now);
      const { dayKey, monthKey } = getPeriodKeys(ctx.now, orgTz, billingCycleStartDay);

      if (ctx.usedRedis && this.redis) {
        const pairs: Array<[string, string]> = [
          [
            `agy:spend:user_daily:${ctx.user.userId}:${dayKey}`,
            `agy:inflight:user_daily:${ctx.user.userId}:${dayKey}`,
          ],
          [
            `agy:spend:user_monthly:${ctx.user.userId}:${monthKey}`,
            `agy:inflight:user_monthly:${ctx.user.userId}:${monthKey}`,
          ],
          [
            `agy:spend:team_monthly:${ctx.user.teamId}:${monthKey}`,
            `agy:inflight:team_monthly:${ctx.user.teamId}:${monthKey}`,
          ],
          [
            `agy:spend:bu_monthly:${ctx.user.buId}:${monthKey}`,
            `agy:inflight:bu_monthly:${ctx.user.buId}:${monthKey}`,
          ],
          [
            `agy:spend:org_monthly:${ctx.user.orgId}:${monthKey}`,
            `agy:inflight:org_monthly:${ctx.user.orgId}:${monthKey}`,
          ],
        ];
        const keys = pairs.flat();
        const settleRequestId = ctx.requestId?.trim() || crypto.randomUUID();
        await this.evalLua(keys, [
          'SETTLE',
          formatMicroUsdInteger(ctx.reservedMicroUsd),
          formatMicroUsdInteger(actualMicro),
          '172800',
          '3888000',
          '3888000',
          '3888000',
          '3888000',
          settleRequestId,
          '3900',
        ]).catch((err) => {
          console.error(
            '[BudgetEngine] Redis SETTLE failed:',
            err instanceof Error ? err.message : String(err),
          );
        });
      } else if (ctx.reservedMicroUsd > 0) {
        const scopes: Array<[EnforcementScope, string, string]> = [
          ['user_daily', ctx.user.userId, dayKey],
          ['user_monthly', ctx.user.userId, monthKey],
          ['team_monthly', ctx.user.teamId, monthKey],
          ['bu_monthly', ctx.user.buId, monthKey],
          ['org_monthly', ctx.user.orgId, monthKey],
        ];
        for (const [scope, id, period] of scopes) {
          const key = this.inflightKey(scope, id, period);
          const nextVal = Math.max(0, (this.localInflight.get(key) ?? 0) - ctx.reservedMicroUsd);
          if (nextVal === 0) {
            this.localInflight.delete(key);
          } else {
            this.localInflight.set(key, nextVal);
          }
        }
      }

      // Recompute post-settlement snapshots merging durable DB ledger & live Redis counters
      const [descriptors, redisSpendByScope] = await Promise.all([
        this.loadScopeDescriptors(ctx.user, ctx.now),
        ctx.usedRedis && this.redis
          ? this.getUserScopeRedisSpend(ctx.user, ctx.now)
          : Promise.resolve(new Map<EnforcementScope, number>()),
      ]);
      const nowIso = new Date().toISOString();
      const scopesAfter: ScopeCheckSnapshot[] = [];
      const additionalAlerts: BudgetAlertEvent[] = [];

      for (let i = 0; i < descriptors.length; i += 1) {
        const d = descriptors[i];
        const before = ctx.scopesBefore[i];
        const sqlAfterMicro = await this.repo.getSingleScopeSpendMicroUsd(
          d.scope,
          d.scopeId,
          d.sinceIso,
        );
        const spendAfterMicro = Math.max(sqlAfterMicro, redisSpendByScope.get(d.scope) ?? 0);
        const spendAfterUsd = microUsdToUsd(spendAfterMicro);
        const pctAfter = computeUtilizationPct(spendAfterUsd, d.limitUsd, d.isUncapped);

        scopesAfter.push({
          scope: d.scope,
          scopeId: d.scopeId,
          scopeName: d.scopeName,
          spendBeforeUsd: before?.spendBeforeUsd ?? spendAfterUsd,
          spendAfterUsd,
          effectiveLimitUsd: d.limitUsd,
          pctBefore: before?.pctBefore ?? pctAfter,
          pctAfter,
          status: computeBudgetStatus(pctAfter, {
            ...(d.policy ?? DEFAULT_BUDGET_THRESHOLDS),
            monthlyUncapped: d.isUncapped,
          }),
        });

        if (!d.isUncapped && d.limitMicroUsd > 0 && actualMicro > 0) {
          const emitted = await this.emitAlertsForScope({
            desc: d,
            pct: pctAfter,
            spendUsd: spendAfterUsd,
            requestedModel: ctx.requestedModel,
            userEmail: ctx.user.email,
            nowIso,
          });
          additionalAlerts.push(...emitted);
        }
      }

      return { scopesAfter, additionalAlerts };
    });
  }

  public computeScopePolicyTopup(policy: BudgetPolicy, now: Date = new Date()): number {
    return computeActiveTopupUsd(policy, now);
  }
}
