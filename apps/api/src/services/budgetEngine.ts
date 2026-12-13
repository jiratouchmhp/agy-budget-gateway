import crypto from 'node:crypto';
import fs from 'node:fs';
import { Redis, type RedisOptions } from 'ioredis';
import {
  DEFAULT_BUDGET_THRESHOLDS,
  DEFAULT_DOWNGRADE_MAP,
  computeActiveTopupUsd,
  computeBudgetStatus,
  computeEffectiveLimitUsd,
  computeUtilizationPct,
  microUsdToUsd,
  resolveModelAlias,
  usdToMicroUsd,
  type AlertActionTaken,
  type BudgetAlertEvent,
  type BudgetDecision,
  type BudgetPolicy,
  type EnforcementScope,
  type ModelCatalogEntry,
  type ScopeCheckSnapshot,
  type ScopeType,
  type User,
} from '@agy/shared';
import type { AppConfig } from '../config.js';
import type { ControlPlaneRepository } from '../db/repository.js';

export class BudgetServiceUnavailableError extends Error {
  public readonly statusCode = 503;
  constructor(message: string) {
    super(message);
    this.name = 'BudgetServiceUnavailableError';
  }
}

export function getUtcBillingMonth(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7);
}

export function getUtcDateKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function getUtcMonthStartIso(now: Date = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0)).toISOString();
}

export function getUtcDayStartIso(now: Date = new Date()): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0),
  ).toISOString();
}

export interface BudgetCheckInput {
  user: User;
  requestedModel: string;
  estReserveMicroUsd: number;
  now?: Date;
}

export interface BudgetReservationContext {
  user: User;
  now: Date;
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
}

const FALLBACK_LUA_SCRIPT = `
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
      if topup_exp > 0 and now_sec > topup_exp then topup_val = 0 end
      local effective_limit = limit_val + topup_val
      local alert1_pct = tonumber(redis.call("HGET", policy_key, "alert1_pct")) or 70
      local alert2_pct = tonumber(redis.call("HGET", policy_key, "alert2_pct")) or 85
      local downgrade_pct = tonumber(redis.call("HGET", policy_key, "downgrade_pct")) or 90
      local hard_stop_pct = tonumber(redis.call("HGET", policy_key, "hard_stop_pct")) or 100
      local spend = tonumber(redis.call("GET", spend_key)) or 0
      local inflight = tonumber(redis.call("GET", inflight_key)) or 0
      local projected = spend + inflight + est_micro
      local pct = math.floor((projected * 100) / effective_limit)
      if pct > highest_pct then highest_pct = pct end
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
        if triggered_scope == "" then triggered_scope = scope_label end
      end
    end
  end
  if action ~= "BLOCK" and est_micro > 0 then
    for i = 0, 4 do
      local inflight_key = KEYS[(i * 3) + 2]
      redis.call("INCRBY", inflight_key, est_micro)
      redis.call("EXPIRE", inflight_key, 600)
    end
  end
  return { action, triggered_scope, highest_pct, table.concat(new_alerts, ",") }
elseif mode == "SETTLE" then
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
      if remaining < 0 then redis.call("SET", inflight_key, 0, "EX", 600) end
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
  limitUsd: number;
  limitMicroUsd: number;
}

export function buildRedisOptions(
  config: Pick<AppConfig, 'redisCaCert' | 'redisSsl'>,
): RedisOptions {
  const options: RedisOptions = {
    maxRetriesPerRequest: 2,
    connectTimeout: 3_000,
    lazyConnect: true,
  };
  if (config.redisCaCert || config.redisSsl) {
    options.tls = config.redisCaCert
      ? { ca: [config.redisCaCert], rejectUnauthorized: true }
      : {};
  }
  return options;
}

/**
 * Atomic 5-Scope Micro-USD Hierarchical Budget Engine.
 * Evaluates: `user_daily` -> `user_monthly` -> `team_monthly` -> `bu_monthly` -> `org_monthly`.
 * - Production GCP / Docker mode (`REDIS_URL` set): executes `gateway/redis_budget.lua` via `ioredis`.
 * - Local Dev / Test mode: serialized atomic in-process inflight reservations + SQLite ledger.
 */
export class BudgetEngine {
  private redis: Redis | null = null;
  private luaSha: string | null = null;
  private readonly luaSource: string;
  private readonly localInflight = new Map<string, number>();
  private lockChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly repo: ControlPlaneRepository,
    private readonly config: AppConfig,
  ) {
    if (config.luaScriptPath && fs.existsSync(config.luaScriptPath)) {
      this.luaSource = fs.readFileSync(config.luaScriptPath, 'utf8');
    } else {
      this.luaSource = FALLBACK_LUA_SCRIPT;
    }
  }

  public get mode(): 'redis' | 'local' {
    return this.config.redisUrl ? 'redis' : 'local';
  }

  public async init(): Promise<void> {
    if (!this.config.redisUrl) return;
    this.redis = new Redis(this.config.redisUrl, buildRedisOptions(this.config));
    try {
      await this.redis.connect();
      this.luaSha = String(await this.redis.script('LOAD', this.luaSource));
      await this.syncAllPoliciesToRedis();
    } catch {
      // Keep client instance; runtime calls will honor `opsSettings.failClosedOnRedisError`.
    }
  }

  public async close(): Promise<void> {
    if (this.redis) {
      await this.redis.quit().catch(() => {
        this.redis?.disconnect();
      });
      this.redis = null;
      this.luaSha = null;
    }
  }

  private inflightKey(scope: EnforcementScope, scopeId: string, period: string): string {
    return `${scope}:${scopeId}:${period}`;
  }

  public getLocalInflightMicroUsd(
    scope: EnforcementScope,
    scopeId: string,
    now: Date = new Date(),
  ): number {
    const period = scope === 'user_daily' ? getUtcDateKey(now) : getUtcBillingMonth(now);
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

  public async syncPolicyToRedis(policy: BudgetPolicy): Promise<void> {
    if (!this.redis) return;
    try {
      const topupExpEpoch = policy.tempTopupExpiresAt
        ? Math.floor(Date.parse(policy.tempTopupExpiresAt) / 1000)
        : 0;
      const baseKey = `agy:policy:${policy.scopeType}:${policy.scopeId}`;
      const pipe = this.redis.pipeline();
      pipe.hset(baseKey, {
        limit_micro_usd: String(usdToMicroUsd(policy.monthlyUsdLimit)),
        topup_micro_usd: String(usdToMicroUsd(policy.tempTopupUsd)),
        topup_expires_epoch: String(Number.isFinite(topupExpEpoch) ? topupExpEpoch : 0),
        alert1_pct: String(policy.alertPct1),
        alert2_pct: String(policy.alertPct2),
        downgrade_pct: String(policy.downgradePct),
        hard_stop_pct: String(policy.hardStopPct),
      });
      if (policy.scopeType === 'user') {
        const dailyKey = `agy:policy:user_daily:${policy.scopeId}`;
        if (policy.dailyUsdLimit && policy.dailyUsdLimit > 0) {
          pipe.hset(dailyKey, {
            limit_micro_usd: String(usdToMicroUsd(policy.dailyUsdLimit)),
            topup_micro_usd: '0',
            topup_expires_epoch: '0',
            alert1_pct: String(policy.alertPct1),
            alert2_pct: String(policy.alertPct2),
            downgrade_pct: String(policy.downgradePct),
            hard_stop_pct: String(policy.hardStopPct),
          });
        } else {
          pipe.del(dailyKey);
        }
      }
      await pipe.exec();
    } catch {
      // Non-fatal during policy update if Redis is temporarily disconnected.
    }
  }

  public async syncAllPoliciesToRedis(): Promise<void> {
    if (!this.redis) return;
    const policies = await this.repo.listBudgetPolicies();
    for (const p of policies) {
      await this.syncPolicyToRedis(p);
    }
  }

  private resolveDowngradeTarget(
    requestedModel: string,
    triggeredPolicy: BudgetPolicy | null,
    catalog: ModelCatalogEntry[],
  ): string | null {
    const resolved = resolveModelAlias(requestedModel);
    const policyMap = triggeredPolicy?.downgradeMap;
    const defaultTarget = DEFAULT_DOWNGRADE_MAP[resolved];

    // 1. Honor explicit custom policy override if different from default
    if (policyMap && policyMap[resolved] && policyMap[resolved] !== defaultTarget) {
      const candidate = policyMap[resolved];
      return candidate !== resolved ? candidate : null;
    }

    // 2. Honor live Model Catalog downgrade target (Ops Model Garden CRUD)
    const entry = catalog.find((m) => m.modelId === resolved);
    if (entry) {
      if (!entry.downgradeTargetModelId || entry.downgradeTargetModelId === resolved) {
        return null;
      }
      const targetEntry = catalog.find((m) => m.modelId === entry.downgradeTargetModelId);
      if (targetEntry && !targetEntry.enabled) {
        return null;
      }
      return entry.downgradeTargetModelId;
    }

    // 3. Fallback to policy map or static default map
    const fallback = policyMap?.[resolved] ?? defaultTarget ?? null;
    return fallback && fallback !== resolved ? fallback : null;
  }

  private async loadScopeDescriptors(user: User, now: Date): Promise<ScopeDescriptor[]> {
    const dayKey = getUtcDateKey(now);
    const monthKey = getUtcBillingMonth(now);
    const dayStartIso = getUtcDayStartIso(now);
    const monthStartIso = getUtcMonthStartIso(now);

    const [userPolicy, teamPolicy, buPolicy, orgPolicy, team, bu, org] = await Promise.all([
      this.repo.getBudgetPolicy('user', user.userId),
      this.repo.getBudgetPolicy('team', user.teamId),
      this.repo.getBudgetPolicy('bu', user.buId),
      this.repo.getBudgetPolicy('org', user.orgId),
      this.repo.getTeam(user.teamId),
      this.repo.getBusinessUnit(user.buId),
      this.repo.getOrganization(user.orgId),
    ]);

    const userDailyLimit = userPolicy?.dailyUsdLimit ?? 0;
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
        const dedupKey = `${params.desc.scope}:${params.desc.scopeId}:${params.desc.period}:${th.pct}`;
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
  ): { keys: string[]; labels: EnforcementScope[]; tags: string[] } {
    const day = getUtcDateKey(now);
    const month = getUtcBillingMonth(now);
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
      const resolvedModel = resolveModelAlias(input.requestedModel);
      const estMicro = Math.max(0, Math.round(input.estReserveMicroUsd));
      const [descriptors, opsSettings, catalog] = await Promise.all([
        this.loadScopeDescriptors(input.user, now),
        this.repo.getOpsSettings(),
        this.repo.listModels(),
      ]);

      // Fetch live DB spend for every scope (always needed for accurate UI snapshots & local mode)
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
      const alertsEmitted: BudgetAlertEvent[] = [];
      const scopesBefore: ScopeCheckSnapshot[] = [];

      if (this.redis) {
        try {
          const { keys, labels, tags } = this.buildRedisScopeKeys(input.user, now);
          const luaRes = await this.evalLua(keys, [
            'CHECK_AND_RESERVE',
            String(estMicro),
            String(Math.floor(now.getTime() / 1000)),
            'agy:alerted',
            ...labels,
            ...tags,
          ]);
          usedRedis = true;
          action = String(luaRes[0]) as BudgetDecision;
          const trigStr = String(luaRes[1] ?? '');
          triggeredScope = trigStr ? (trigStr as EnforcementScope) : null;
          highestPct = Number(luaRes[2] ?? 0);
          const descMatch = descriptors.find((d) => d.scope === triggeredScope);
          triggeredPolicy = descMatch?.policy ?? null;

          // Build scope snapshots & persist any newly triggered alerts into SQL alerts table
          for (const d of descriptors) {
            const spendMicro = spendByScope.get(d.scope) ?? 0;
            const spendUsd = microUsdToUsd(spendMicro);
            const pctBefore = computeUtilizationPct(spendUsd, d.limitUsd);
            const projectedUsd = microUsdToUsd(spendMicro + estMicro);
            const pctProjected = computeUtilizationPct(projectedUsd, d.limitUsd);
            scopesBefore.push({
              scope: d.scope,
              scopeId: d.scopeId,
              scopeName: d.scopeName,
              spendBeforeUsd: spendUsd,
              spendAfterUsd: spendUsd,
              effectiveLimitUsd: d.limitUsd,
              pctBefore,
              pctAfter: pctBefore,
              status: computeBudgetStatus(pctBefore, d.policy ?? DEFAULT_BUDGET_THRESHOLDS),
            });
            if (d.limitMicroUsd > 0) {
              const newlyEmitted = await this.emitAlertsForScope({
                desc: d,
                pct: pctProjected,
                spendUsd: projectedUsd,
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
        for (const d of descriptors) {
          const spendMicro = spendByScope.get(d.scope) ?? 0;
          const inflightMicro = this.localInflight.get(this.inflightKey(d.scope, d.scopeId, d.period)) ?? 0;
          const spendUsd = microUsdToUsd(spendMicro);
          const pctBefore = computeUtilizationPct(spendUsd, d.limitUsd);

          scopesBefore.push({
            scope: d.scope,
            scopeId: d.scopeId,
            scopeName: d.scopeName,
            spendBeforeUsd: spendUsd,
            spendAfterUsd: spendUsd,
            effectiveLimitUsd: d.limitUsd,
            pctBefore,
            pctAfter: pctBefore,
            status: computeBudgetStatus(pctBefore, d.policy ?? DEFAULT_BUDGET_THRESHOLDS),
          });

          if (d.limitMicroUsd <= 0) {
            continue;
          }

          const projectedMicro = spendMicro + inflightMicro + estMicro;
          const pctProjected = (projectedMicro * 100) / d.limitMicroUsd;
          if (pctProjected > highestPct) {
            highestPct = Number(pctProjected.toFixed(1));
          }

          const policy = d.policy;
          const downgradePct = policy?.downgradePct ?? DEFAULT_BUDGET_THRESHOLDS.downgradePct;
          const hardStopPct = policy?.hardStopPct ?? DEFAULT_BUDGET_THRESHOLDS.hardStopPct;

          const newlyEmitted = await this.emitAlertsForScope({
            desc: d,
            pct: pctProjected,
            spendUsd: microUsdToUsd(projectedMicro),
            requestedModel: resolvedModel,
            userEmail: input.user.email,
            nowIso,
          });
          alertsEmitted.push(...newlyEmitted);

          if (pctProjected >= hardStopPct && action !== 'BLOCK') {
            action = 'BLOCK';
            triggeredScope = d.scope;
            triggeredPolicy = policy;
          } else if (pctProjected >= downgradePct && action === 'ALLOW') {
            action = 'DOWNGRADE';
            triggeredScope = d.scope;
            triggeredPolicy = policy;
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
      const dayKey = getUtcDateKey(ctx.now);
      const monthKey = getUtcBillingMonth(ctx.now);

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
        await this.evalLua(keys, [
          'SETTLE',
          String(ctx.reservedMicroUsd),
          String(actualMicro),
          '172800',
          '3888000',
          '3888000',
          '3888000',
          '3888000',
        ]).catch(() => {
          // Best-effort settlement; durable SQL ledger already recorded truth.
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

      // Recompute post-settlement snapshots from durable DB ledger
      const descriptors = await this.loadScopeDescriptors(ctx.user, ctx.now);
      const nowIso = new Date().toISOString();
      const scopesAfter: ScopeCheckSnapshot[] = [];
      const additionalAlerts: BudgetAlertEvent[] = [];

      for (let i = 0; i < descriptors.length; i += 1) {
        const d = descriptors[i];
        const before = ctx.scopesBefore[i];
        const spendAfterMicro = await this.repo.getSingleScopeSpendMicroUsd(
          d.scope,
          d.scopeId,
          d.sinceIso,
        );
        const spendAfterUsd = microUsdToUsd(spendAfterMicro);
        const pctAfter = computeUtilizationPct(spendAfterUsd, d.limitUsd);

        scopesAfter.push({
          scope: d.scope,
          scopeId: d.scopeId,
          scopeName: d.scopeName,
          spendBeforeUsd: before?.spendBeforeUsd ?? spendAfterUsd,
          spendAfterUsd,
          effectiveLimitUsd: d.limitUsd,
          pctBefore: before?.pctBefore ?? pctAfter,
          pctAfter,
          status: computeBudgetStatus(pctAfter, d.policy ?? DEFAULT_BUDGET_THRESHOLDS),
        });

        if (d.limitMicroUsd > 0 && actualMicro > 0) {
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
