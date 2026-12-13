-- Atomic Multi-Scope Hierarchical Budget Lua Script (Memorystore Redis 7.2)
-- All monetary units are integer micro-USD ($1.00 = 1,000,000 micro-USD).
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
--
-- Returns array: { action ("ALLOW"|"DOWNGRADE"|"BLOCK"), triggered_scope, max_pct_int, newly_crossed_alerts_csv }

local mode = ARGV[1]

if mode == "CHECK_AND_RESERVE" then
  local est_micro = tonumber(ARGV[2]) or 0
  local now_sec = tonumber(ARGV[3]) or 0
  local alert_prefix = ARGV[4]

  local action = "ALLOW"
  local triggered_scope = ""
  local highest_pct = 0
  local new_alerts = {}

  for i = 0, 4 do
    local base = i * 3
    local spend_key = KEYS[base + 1]
    local inflight_key = KEYS[base + 2]
    local policy_key = KEYS[base + 3]
    local scope_label = ARGV[5 + i]
    local scope_tag = ARGV[10 + i]

    local limit_val = tonumber(redis.call("HGET", policy_key, "limit_micro_usd"))
    if limit_val and limit_val > 0 then
      local topup_val = tonumber(redis.call("HGET", policy_key, "topup_micro_usd")) or 0
      local topup_exp = tonumber(redis.call("HGET", policy_key, "topup_expires_epoch")) or 0
      if topup_exp > 0 and now_sec > topup_exp then
        topup_val = 0
      end
      local effective_limit = limit_val + topup_val

      local alert1_pct = tonumber(redis.call("HGET", policy_key, "alert1_pct")) or 70
      local alert2_pct = tonumber(redis.call("HGET", policy_key, "alert2_pct")) or 85
      local downgrade_pct = tonumber(redis.call("HGET", policy_key, "downgrade_pct")) or 90
      local hard_stop_pct = tonumber(redis.call("HGET", policy_key, "hard_stop_pct")) or 100

      local spend = tonumber(redis.call("GET", spend_key)) or 0
      local inflight = tonumber(redis.call("GET", inflight_key)) or 0
      local projected = spend + inflight + est_micro
      local pct = math.floor((projected * 100) / effective_limit)

      if pct > highest_pct then
        highest_pct = pct
      end

      -- Deduplicated threshold alert checks
      local thresholds = { alert1_pct, alert2_pct, downgrade_pct, hard_stop_pct }
      for _, th in ipairs(thresholds) do
        if pct >= th then
          local dedup_key = alert_prefix .. ":" .. scope_label .. ":" .. scope_tag .. ":" .. tostring(th)
          if redis.call("SET", dedup_key, "1", "NX", "EX", 3888000) then
            table.insert(new_alerts, scope_label .. ":" .. tostring(th))
          end
        end
      end

      if pct >= hard_stop_pct then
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

  -- Reserve estimated cost atomically across all 5 inflight counters if admitted
  if action ~= "BLOCK" and est_micro > 0 then
    for i = 0, 4 do
      local inflight_key = KEYS[(i * 3) + 2]
      redis.call("INCRBY", inflight_key, est_micro)
      redis.call("EXPIRE", inflight_key, 600)
    end
  end

  return { action, triggered_scope, highest_pct, table.concat(new_alerts, ",") }

elseif mode == "SETTLE" then
  -- KEYS = 5 pairs (10 keys): (spend_key, inflight_key) per scope
  -- ARGV[2] = reserved_micro_usd to release
  -- ARGV[3] = actual_cost_micro_usd to charge
  -- ARGV[4..8] = TTL seconds per spend key (172800 for daily, 3888000 for monthly)
  local reserved = tonumber(ARGV[2]) or 0
  local actual = tonumber(ARGV[3]) or 0

  for i = 0, 4 do
    local spend_key = KEYS[(i * 2) + 1]
    local inflight_key = KEYS[(i * 2) + 2]
    local ttl = tonumber(ARGV[4 + i]) or 3888000

    if actual > 0 then
      redis.call("INCRBY", spend_key, actual)
      redis.call("EXPIRE", spend_key, ttl)
    end
    if reserved > 0 then
      local remaining = redis.call("DECRBY", inflight_key, reserved)
      if remaining < 0 then
        redis.call("SET", inflight_key, 0, "EX", 600)
      end
    end
  end

  return { "OK" }
end

return { "ERR_UNKNOWN_MODE" }
