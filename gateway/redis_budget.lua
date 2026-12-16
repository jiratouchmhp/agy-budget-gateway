-- Atomic Multi-Scope Hierarchical Budget Lua Script (Memorystore Redis 7.2)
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
--
-- Returns array: { action ("ALLOW"|"DOWNGRADE"|"BLOCK"), triggered_scope, max_pct_int, newly_crossed_alerts_csv }

local MAX_PRUNE_PER_CALL = 100

local function sync_inflight_mirror(inflight_key, sum_key, total_micro, key_ttl)
  if total_micro > 0 then
    redis.call("SET", sum_key, total_micro, "EX", key_ttl)
    redis.call("SET", inflight_key, total_micro, "EX", key_ttl)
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
      now_sec,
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
  local est_micro = tonumber(ARGV[2]) or 0
  local now_sec = tonumber(ARGV[3]) or 0
  local alert_prefix = ARGV[4]
  local request_id = ARGV[15] or ""
  local reservation_ttl = tonumber(ARGV[16]) or 3600
  if reservation_ttl < 60 then
    reservation_ttl = 60
  end
  local key_ttl = reservation_ttl + 300

  local action = "ALLOW"
  local triggered_scope = ""
  local highest_pct = 0
  local new_alerts = {}
  local pruned_scopes = {}

  for i = 0, 4 do
    local base = i * 3
    local spend_key = KEYS[base + 1]
    local inflight_key = KEYS[base + 2]
    local policy_key = KEYS[base + 3]
    local scope_label = ARGV[5 + i]
    local scope_tag = ARGV[10 + i]

    local raw_limit = redis.call("HGET", policy_key, "limit_micro_usd")
    local monthly_uncapped = redis.call("HGET", policy_key, "monthly_uncapped")
    local limit_val = tonumber(raw_limit)
    -- Skip scope when no policy row exists (raw_limit == false) or explicitly marked uncapped ("1").
    -- Explicit limit_micro_usd == 0 (when monthly_uncapped ~= "1") enforces a $0 Hard-Stop freeze.
    if limit_val and limit_val >= 0 and monthly_uncapped ~= "1" then
      local topup_val = sum_active_topups(policy_key, now_sec)
      local effective_limit = limit_val + topup_val

      local alert1_pct = tonumber(redis.call("HGET", policy_key, "alert1_pct")) or 70
      local alert2_pct = tonumber(redis.call("HGET", policy_key, "alert2_pct")) or 85
      local downgrade_pct = tonumber(redis.call("HGET", policy_key, "downgrade_pct")) or 90
      local hard_stop_pct = tonumber(redis.call("HGET", policy_key, "hard_stop_pct")) or 100

      local spend = tonumber(redis.call("GET", spend_key)) or 0
      local inflight = prune_and_get_inflight(inflight_key, now_sec, key_ttl)
      pruned_scopes[i] = true
      local projected = spend + inflight + est_micro
      local pct = 100
      if effective_limit > 0 then
        pct = math.floor((projected * 100) / effective_limit)
      end

      if pct > highest_pct then
        highest_pct = pct
      end

      -- Deduplicated threshold alert checks (includes per-scope projected pct)
      local thresholds = { alert1_pct, alert2_pct, downgrade_pct, hard_stop_pct }
      for _, th in ipairs(thresholds) do
        if pct >= th then
          local dedup_key = alert_prefix .. ":" .. scope_label .. ":" .. scope_tag .. ":" .. tostring(th)
          if redis.call("SET", dedup_key, "1", "NX", "EX", 3888000) then
            table.insert(new_alerts, scope_label .. ":" .. tostring(th) .. ":" .. tostring(pct))
          end
        end
      end

      if effective_limit <= 0 or pct >= hard_stop_pct then
        action = "BLOCK"
        triggered_scope = scope_label
        break
      elseif pct >= downgrade_pct and action ~= "BLOCK" then
        action = "DOWNGRADE"
        if triggered_scope == "" then
          triggered_scope = scope_label
        end
      end
    end
  end

  -- Reserve estimated cost atomically across all 5 scopes in O(1) if admitted
  if action ~= "BLOCK" and est_micro > 0 then
    local expires_at = now_sec + reservation_ttl
    for i = 0, 4 do
      local inflight_key = KEYS[(i * 3) + 2]
      local sum_key = inflight_key .. ":inflight_sum"
      local req_key = inflight_key .. ":inflight_req"
      local exp_key = inflight_key .. ":inflight_exp"

      local base_sum = 0
      if not pruned_scopes[i] then
        base_sum = prune_and_get_inflight(inflight_key, now_sec, key_ttl)
      else
        base_sum = tonumber(redis.call("GET", sum_key)) or 0
      end

      local req_member = request_id
      if req_member == "" then
        local seq_key = inflight_key .. ":anon_seq"
        local seq = redis.call("INCR", seq_key)
        redis.call("EXPIRE", seq_key, key_ttl)
        req_member = "anon:" .. tostring(now_sec) .. ":" .. tostring(seq)
      end

      local prev_amt = tonumber(redis.call("HGET", req_key, req_member)) or 0
      local delta = est_micro - prev_amt

      redis.call("HSET", req_key, req_member, est_micro)
      redis.call("ZADD", exp_key, expires_at, req_member)

      local req_ttl = redis.call("TTL", req_key)
      if req_ttl < key_ttl then
        redis.call("EXPIRE", req_key, key_ttl)
      end
      local exp_ttl = redis.call("TTL", exp_key)
      if exp_ttl < key_ttl then
        redis.call("EXPIRE", exp_key, key_ttl)
      end

      local new_sum = base_sum + delta
      if new_sum < 0 then
        new_sum = 0
      end
      sync_inflight_mirror(inflight_key, sum_key, new_sum, key_ttl)
    end
  end

  return { action, triggered_scope, highest_pct, table.concat(new_alerts, ",") }

elseif mode == "SETTLE" then
  -- KEYS = 5 pairs (10 keys): (spend_key, inflight_key) per scope
  -- ARGV[2] = reserved_micro_usd to release
  -- ARGV[3] = actual_cost_micro_usd to charge
  -- ARGV[4..8] = TTL seconds per spend key (172800 for daily, 3888000 for monthly)
  -- ARGV[9] = optional request_id matching CHECK_AND_RESERVE entry
  local reserved = tonumber(ARGV[2]) or 0
  local actual = tonumber(ARGV[3]) or 0
  local request_id = ARGV[9] or ""

  for i = 0, 4 do
    local spend_key = KEYS[(i * 2) + 1]
    local inflight_key = KEYS[(i * 2) + 2]
    local sum_key = inflight_key .. ":inflight_sum"
    local req_key = inflight_key .. ":inflight_req"
    local exp_key = inflight_key .. ":inflight_exp"
    local ttl = tonumber(ARGV[4 + i]) or 3888000

    if actual > 0 then
      redis.call("INCRBY", spend_key, actual)
      redis.call("EXPIRE", spend_key, ttl)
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

      sync_inflight_mirror(inflight_key, sum_key, remaining_inflight, 3900)
    end
  end

  return { "OK" }
end

return { "ERR_UNKNOWN_MODE" }
