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
--   ARGV[17] = optional est_tokens (integer) for O(1) per-minute TPM enforcement
--   ARGV[18] = optional default_user_max_parallel (integer, default 12; 0 disables default)
--
-- Skipped scopes (evaluation keys):
--   A scope whose spend_key is "" is skipped everywhere: no policy check, rate limit, reservation,
--   settlement or release. CHECK_AND_RESERVE and SETTLE must skip the same scopes for a request.
--
-- Fail-Closed Bootstrap Guard:
--   CHECK_AND_RESERVE requires `agy:bootstrap:policies_ready == "1"` AND existing
--   policy hashes for `org_monthly` and every active `bu_monthly`, `team_monthly`,
--   and `user_monthly` scope (each containing numeric `limit_micro_usd >= 0` or
--   `monthly_uncapped` equal to `"1"` / `"true"`). `user_daily` remains optional.
--   Missing keys return `{ "BLOCK", scope, 100, "", "", "POLICIES_NOT_READY", 5 }` -> HTTP 503.
--
-- Optional per-scope rate limit fields in policy hash `agy:policy:<scope>:<id>`:
--   - max_parallel_requests (positive int): O(1) HLEN check on `<inflight_key>:inflight_req`
--     (defaults to 12 on `user_monthly` when unset/empty; set "0" to explicitly disable)
--   - rpm_limit (positive int): O(1) minute bucket `agy:rl:rpm:<scope>:<id>:<min>` (EXPIRE 120)
--   - tpm_limit (positive int): O(1) minute bucket `agy:rl:tpm:<scope>:<id>:<min>` (EXPIRE 120)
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

-- Zero-based positions of the scopes in use. `stride` is the number of keys per scope.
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
