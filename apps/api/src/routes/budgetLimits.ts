import type { FastifyInstance } from 'fastify';
import {
  UpdateBudgetLimitsSchema,
  type BudgetLimitCounts,
  type BudgetLimitRule,
  type BudgetLimitsResponse,
  type BudgetPolicy,
  type UpdateBudgetLimitsResponse,
  type User,
} from '@agy/shared';
import {
  getPeriodKeys,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import {
  buildMetrics,
  getAuthenticatedUser,
  makeFallbackPolicy,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  type AppServices,
} from './context.js';

const COUNT_KEY = { bu: 'units', team: 'teams', user: 'people' } as const;
const noCounts = (): BudgetLimitCounts => ({ units: 0, teams: 0, people: 0 });

const ruleOf = (p: BudgetPolicy): BudgetLimitRule => ({
  alertPct1: p.alertPct1,
  downgradePct: p.downgradePct,
  hardStopPct: p.hardStopPct,
});
const sameRule = (a: BudgetLimitRule, b: BudgetLimitRule): boolean =>
  a.alertPct1 === b.alertPct1 && a.downgradePct === b.downgradePct && a.hardStopPct === b.hardStopPct;

/** The organization's rule, and every budget below it that is in use. */
async function readBudgets(services: AppServices, unitId: string | null) {
  const [orgs, units, teams, users, policies] = await Promise.all([
    services.repo.listOrganizations(),
    services.repo.listBusinessUnits(),
    services.repo.listTeams(),
    services.repo.listUsers({ status: 'active', buId: unitId ?? undefined }),
    services.repo.listBudgetPolicies(),
  ]);
  const byKey = new Map(policies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]));
  const org = orgs[0];
  const orgPolicy = org ? (byKey.get(`org:${org.orgId}`) ?? makeFallbackPolicy('org', org.orgId)) : null;
  const inUse = new Set([
    ...units.filter((u) => !unitId || u.buId === unitId).map((u) => `bu:${u.buId}`),
    ...teams.filter((t) => !unitId || t.buId === unitId).map((t) => `team:${t.teamId}`),
    ...users.map((u) => `user:${u.userId}`),
  ]);
  return { orgPolicy, users, byKey, below: policies.filter((p) => inUse.has(`${p.scopeType}:${p.scopeId}`)) };
}

/** How much of their own cap people have used, as People shows it. */
async function countPeopleByUsedPct(
  services: AppServices,
  users: readonly User[],
  byKey: ReadonlyMap<string, BudgetPolicy>,
): Promise<Pick<BudgetLimitsResponse, 'peopleByUsedPct' | 'peopleWithoutCap'>> {
  const now = new Date();
  const settings = await services.repo.getOpsSettings();
  const timeZone = normalizeTimeZone(settings.defaultResetTimezone);
  const cycleStart = normalizeBillingCycleStartDay(settings.billingCycleStartDay);
  const { monthStartIso, dayStartIso } = getPeriodKeys(now, timeZone, cycleStart);
  const [stored, exported] = await Promise.all([
    services.repo.getScopeSpendSummary({ monthStartIso, dayStartIso }),
    services.bqTelemetry.isFinOpsEnabled
      ? services.bqTelemetry.getScopeSpendSummary({ monthStartIso, dayStartIso }).catch(() => null)
      : null,
  ]);
  const peopleByUsedPct = new Array<number>(101).fill(0);
  let peopleWithoutCap = 0;
  for (const { userId } of users) {
    const policy = byKey.get(`user:${userId}`) ?? makeFallbackPolicy('user', userId);
    if (policy.monthlyUncapped && !policy.dailyUsdLimit) {
      peopleWithoutCap += 1;
      continue;
    }
    const agg = stored.monthlyByUser.get(userId);
    const other = exported?.monthlyByUser.get(userId);
    const { utilizationPct, dailyUtilizationPct } = buildMetrics({
      policy,
      agg: (agg?.spendMicroUsd ?? 0) >= (other?.spendMicroUsd ?? 0) ? agg : other,
      dailyMicroUsd: Math.max(stored.dailyByUser.get(userId) ?? 0, exported?.dailyByUser.get(userId) ?? 0),
      inflightMicroUsd: services.budgetEngine.getLocalInflightMicroUsd(
        'user_monthly',
        userId,
        now,
        cycleStart,
        timeZone,
      ),
      now,
    });
    const used = Math.max(policy.monthlyUncapped ? 0 : utilizationPct, dailyUtilizationPct ?? 0);
    peopleByUsedPct[Math.min(100, Math.max(0, Math.floor(used)))] += 1;
  }
  return { peopleByUsedPct, peopleWithoutCap };
}

export function registerBudgetLimitRoutes(app: FastifyInstance, services: AppServices): void {
  async function describe(unitId: string | null): Promise<BudgetLimitsResponse | null> {
    const { orgPolicy, users, byKey, below } = await readBudgets(services, unitId);
    if (!orgPolicy) return null;
    const rule = ruleOf(orgPolicy);
    const follow = noCounts();
    const own = noCounts();
    for (const p of below) {
      if (p.scopeType === 'org') continue;
      (sameRule(ruleOf(p), rule) ? follow : own)[COUNT_KEY[p.scopeType]] += 1;
    }
    return { rule, people: users.length, ...(await countPeopleByUsedPct(services, users, byKey)), follow, own };
  }
  const NO_ORG = { error: 'There is no organization yet', code: 'NOT_FOUND' };

  app.get('/api/v1/budgets/limits', async (req, reply) => {
    const user = getAuthenticatedUser(req);
    return (await describe(user?.role === 'bu_admin' ? user.buId : null)) ?? reply.code(404).send(NO_ORG);
  });

  app.put('/api/v1/budgets/limits', async (req, reply) => {
    const input = parseOrReply(UpdateBudgetLimitsSchema, req.body, reply);
    if (!input) return;
    const { orgPolicy, below } = await readBudgets(services, null);
    if (!orgPolicy) return reply.code(404).send(NO_ORG);
    const before = ruleOf(orgPolicy);
    if (!sameRule(before, input.expected)) {
      return reply.code(409).send({ error: 'Somebody else changed these limits in the meantime', code: 'STALE_LIMITS' });
    }
    const after: BudgetLimitRule = {
      alertPct1: input.alertPct1,
      downgradePct: input.downgradePct,
      hardStopPct: input.hardStopPct,
    };
    const updatedBy = resolveActorEmail(req, 'ops-admin');
    const changed = noCounts();
    if (!sameRule(before, after)) {
      const targets = below.filter(
        (p): p is BudgetPolicy & { scopeType: 'bu' | 'team' | 'user' } =>
          p.scopeType !== 'org' && sameRule(ruleOf(p), before),
      );
      const savedPolicies = await services.repo.withTransaction(async () => {
        const savedList: BudgetPolicy[] = [];
        for (const p of targets) {
          savedList.push(
            await services.repo.upsertBudgetPolicy(p.scopeType, p.scopeId, {
              monthlyUsdLimit: p.monthlyUsdLimit,
              monthlyUncapped: p.monthlyUncapped,
              ...after,
              // The second reminder stays where it was, as long as it still fits between the other two.
              alertPct2: Math.min(after.downgradePct, Math.max(after.alertPct1, p.alertPct2)),
              updatedBy,
            }),
          );
          changed[COUNT_KEY[p.scopeType]] += 1;
        }
        savedList.push(
          await services.repo.upsertBudgetPolicy(orgPolicy.scopeType, orgPolicy.scopeId, {
            monthlyUsdLimit: orgPolicy.monthlyUsdLimit,
            monthlyUncapped: orgPolicy.monthlyUncapped,
            ...after,
            alertPct2: Math.min(after.downgradePct, Math.max(after.alertPct1, orgPolicy.alertPct2)),
            updatedBy,
          }),
        );
        return savedList;
      });
      const REDIS_BATCH = 25;
      for (let i = 0; i < savedPolicies.length; i += REDIS_BATCH) {
        await Promise.all(
          savedPolicies.slice(i, i + REDIS_BATCH).map((s) => services.budgetEngine.syncPolicyToRedis(s)),
        );
      }
      await recordAdminAudit(services, req, {
        action: 'budget.limits_update',
        targetType: 'org',
        targetId: orgPolicy.scopeId,
        summary: `Budget limits set to ${after.alertPct1}%, ${after.downgradePct}% and ${after.hardStopPct}% for ${changed.units} units, ${changed.teams} teams and ${changed.people} people`,
        before,
        after: { ...after, changed },
      });
    }
    const response: UpdateBudgetLimitsResponse = { ...(await describe(null))!, changed };
    return response;
  });
}
