import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  DEFAULT_BUDGET_THRESHOLDS,
  DEFAULT_DOWNGRADE_MAP,
  ModelProviderFilterSchema,
  ScopeTypeSchema,
  UsageAnalyticsQuerySchema,
  UsageTimeRangeSchema,
  addDaysToDateKey,
  computeActiveTopupUsd,
  computeBudgetStatus,
  computeEffectiveLimitUsd,
  computeUtilizationPct,
  getBillingMonthBounds,
  resolveModelAlias,
  type AttributionDimension,
  type BudgetEnforcementMode,
  type BudgetPolicy,
  type BudgetRunwayResponse,
  type BudgetRunwayRisk,
  type BudgetRunwayRow,
  type BusinessUnit,
  type CohortRetentionResponse,
  type CompareScopeScorecard,
  type CompareScopeSeries,
  type CompareScopesResponse,
  type DeepDiveAttributionResponse,
  type DeepDiveFilter,
  type DeepDiveGovernanceResponse,
  type DeepDiveReliabilityResponse,
  type DeepDiveScopeSummary,
  type DeepDiveSessionsResponse,
  type ModelCatalogEntry,
  type OpsSettings,
  type Organization,
  type ScopeType,
  type Team,
  type ThresholdBacktestResult,
  type ToolDeepDiveDiagnosticsResponse,
  type UsageTimeRange,
  type User,
  type UserRole,
} from '@agy/shared';
import type { GovernanceBacktestOptions } from '../db/deepDiveQueries.js';
import { SESSION_LENGTH_BUCKETS, type MonthStart } from '../db/pathQueries.js';
import type {
  BigQueryGovernanceUserSpendRow,
  BigQueryRunwayScopeRollup,
} from '../services/bigqueryTelemetry.js';
import {
  getDateKeyInTz,
  getLocalMidnightIsoInTz,
  getMonthKey,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import { resolveUsageWindow } from '../services/telemetryAggregator.js';
import {
  getAuthenticatedUser,
  parseOrReply,
  resolveReportScope,
  type AppServices,
} from './context.js';

const BillingMonthQuerySchema = z
  .string()
  .trim()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Must be YYYY-MM')
  .optional();

const OptionalFilterString = z
  .string()
  .trim()
  .max(128)
  .transform((v) => (v === '' || v.toLowerCase() === 'all' ? undefined : v))
  .optional();

const BaseDeepDiveQuerySchema = z.object({
  scopeType: ScopeTypeSchema.optional(),
  scopeId: z.string().trim().min(1).max(128).optional(),
  range: UsageTimeRangeSchema.optional(),
  month: BillingMonthQuerySchema,
  from: UsageAnalyticsQuerySchema.shape.from,
  to: UsageAnalyticsQuerySchema.shape.to,
  provider: ModelProviderFilterSchema.optional(),
  modelId: OptionalFilterString,
  clientSurface: z
    .string()
    .trim()
    .max(64)
    .transform((v) => (v === '' || v.toLowerCase() === 'all' ? undefined : v))
    .optional(),
  repoSlug: OptionalFilterString,
  projectTag: OptionalFilterString,
  workflowType: z
    .string()
    .trim()
    .max(64)
    .transform((v) => (v === '' || v.toLowerCase() === 'all' ? undefined : v))
    .optional(),
});

const SessionsQuerySchema = BaseDeepDiveQuerySchema.extend({
  search: z.string().trim().max(128).optional(),
  sortBy: z.string().trim().max(64).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

const AttributionQuerySchema = BaseDeepDiveQuerySchema.extend({
  dimension: z.enum(['repo', 'project', 'workflow']).default('repo'),
  search: z.string().trim().max(128).optional(),
  sortBy: z.string().trim().max(64).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

const OptionalFiniteNumber = (min: number, max: number) =>
  z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    z.coerce.number().min(min).max(max).optional(),
  );

const GovernanceQuerySchema = BaseDeepDiveQuerySchema.extend({
  alertPct: OptionalFiniteNumber(1, 200),
  downgradePct: OptionalFiniteNumber(1, 200),
  hardStopPct: OptionalFiniteNumber(1, 200),
  dailyCapUsd: OptionalFiniteNumber(0, 1_000_000),
  monthlyCapUsd: OptionalFiniteNumber(0, 10_000_000),
  maxInputTokens: z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    z.coerce.number().int().min(1_000).max(10_000_000).optional(),
  ),
  maxCostPerRequestUsd: OptionalFiniteNumber(0, 10_000),
});

const ReliabilityQuerySchema = BaseDeepDiveQuerySchema.extend({
  sloTargetPct: z.coerce.number().min(50).max(100).default(99.5),
});

const CohortsQuerySchema = BaseDeepDiveQuerySchema.extend({
  granularity: z.enum(['week', 'month']).default('week'),
  seatPriceUsd: OptionalFiniteNumber(1, 10_000),
  seatBenchmarkUsd: OptionalFiniteNumber(1, 10_000),
});

const RunwayQuerySchema = BaseDeepDiveQuerySchema.extend({
  level: z.enum(['bu', 'team', 'user']).optional(),
  targetScopeType: ScopeTypeSchema.optional(),
  billingMonth: BillingMonthQuerySchema,
  search: z.string().trim().max(128).optional(),
  sortBy: z
    .enum(['daysToHardStop', 'utilizationPct', 'mtdSpendUsd', 'spend', 'projectedOverrunUsd', 'overrun', 'dailyBurnRateUsd', 'burn'])
    .default('daysToHardStop'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

const ScopeIdsListSchema = z.preprocess((raw) => {
  if (raw === undefined || raw === null || raw === '') return [];
  const parts = Array.isArray(raw) ? raw : [raw];
  const items = parts
    .flatMap((part) => (typeof part === 'string' ? part.split(',') : []))
    .map((item) => item.trim())
    .filter(Boolean);
  return [...new Set(items)];
}, z.array(z.string().min(1).max(128)).max(6, 'Compare supports at most 6 scopes'));

const CompareQuerySchema = z.object({
  scopeType: z.enum(['bu', 'team']).default('bu'),
  scopeIds: ScopeIdsListSchema,
  months: z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    z.coerce.number().int().min(1).max(12).optional(),
  ),
  range: UsageTimeRangeSchema.optional(),
  month: BillingMonthQuerySchema,
  from: UsageAnalyticsQuerySchema.shape.from,
  to: UsageAnalyticsQuerySchema.shape.to,
  provider: ModelProviderFilterSchema.optional(),
  modelId: OptionalFilterString,
  clientSurface: z
    .string()
    .trim()
    .max(64)
    .transform((v) => (v === '' || v.toLowerCase() === 'all' ? undefined : v))
    .optional(),
  repoSlug: OptionalFilterString,
  projectTag: OptionalFilterString,
  workflowType: z
    .string()
    .trim()
    .max(64)
    .transform((v) => (v === '' || v.toLowerCase() === 'all' ? undefined : v))
    .optional(),
});

const TeamMonthsQuerySchema = BaseDeepDiveQuerySchema.extend({
  level: z.enum(['bu', 'team']).default('team'),
});

/** More lines than this cannot be told apart. */
const MOST_TEAM_LINES = 8;
/** Five finished months and the current one. */
const TEAM_MONTHS = 6;
/** This month and the two before it. */
const PACE_MONTHS = 3;

/** The last `count` billing months, oldest first. The last one is still running. */
function recentMonths(
  now: Date,
  timeZone: string,
  startDay: number,
  count: number,
): Array<MonthStart & { startDate: string; days: number }> {
  const [year, month] = getMonthKey(now, timeZone, startDay).split('-').map(Number);
  return Array.from({ length: count }, (_, i) => {
    const key = new Date(Date.UTC(year, month - count + i, 1)).toISOString().slice(0, 7);
    const { startDate, days } = getBillingMonthBounds(key, startDay);
    return { month: key, startDate, days, startIso: getLocalMidnightIsoInTz(startDate, timeZone) };
  });
}

const ToolDeepDiveQuerySchema = BaseDeepDiveQuerySchema;

const roundTo = (v: number, decimals = 6): number => {
  if (!Number.isFinite(v)) return 0;
  const factor = 10 ** decimals;
  return Math.round(v * factor) / factor;
};
const roundUsd = (v: number): number => roundTo(Math.max(0, v), 6);
const roundPct = (v: number, decimals = 1): number => roundTo(v, decimals);

function cleanProvider(provider: string | undefined): string | undefined {
  if (!provider) return undefined;
  const trimmed = provider.trim().toLowerCase();
  return trimmed && trimmed !== 'all' ? trimmed : undefined;
}

function buildCatalogMap(models: readonly ModelCatalogEntry[]): Map<string, ModelCatalogEntry> {
  const map = new Map<string, ModelCatalogEntry>();
  for (const m of models) {
    map.set(m.modelId, m);
    map.set(resolveModelAlias(m.modelId), m);
  }
  return map;
}

interface ResolvedDeepDiveContext {
  now: Date;
  authUser: User | undefined;
  role: UserRole;
  opsSettings: OpsSettings;
  timeZone: string;
  billingCycleStartDay: number;
  orgs: Organization[];
  bus: BusinessUnit[];
  teams: Team[];
  scope: DeepDiveScopeSummary;
  range: UsageTimeRange;
  month: string | null;
  sinceIso: string;
  untilIso: string;
  todayKey: string;
  dayKeys: string[];
  filter: DeepDiveFilter;
  catalogById: () => Promise<Map<string, ModelCatalogEntry>>;
}

function enforceNonDeveloperRole(
  req: FastifyRequest,
  reply: FastifyReply,
): { allowed: true; authUser: User | undefined; role: UserRole } | { allowed: false } {
  const authUser = getAuthenticatedUser(req);
  const role: UserRole = authUser?.role ?? 'org_admin';
  if (role === 'developer') {
    reply.code(403).send({
      error: 'Developers do not have access to organization deep-dive analytics',
      code: 'FORBIDDEN_ROLE',
    });
    return { allowed: false };
  }
  return { allowed: true, authUser, role };
}

async function resolveDeepDiveContext(
  req: FastifyRequest,
  reply: FastifyReply,
  services: AppServices,
  query: z.infer<typeof BaseDeepDiveQuerySchema> & {
    search?: string;
    sortBy?: string;
    page?: number;
    pageSize?: number;
  },
  defaultRange: UsageTimeRange,
): Promise<ResolvedDeepDiveContext | null> {
  const roleCheck = enforceNonDeveloperRole(req, reply);
  if (!roleCheck.allowed) return null;
  const { authUser, role } = roleCheck;

  const { repo } = services;
  const now = new Date();
  const [opsSettings, orgs, bus, teams, targetPerson] = await Promise.all([
    repo.getOpsSettings(),
    repo.listOrganizations(),
    repo.listBusinessUnits(),
    repo.listTeams(),
    query.scopeType === 'user' && query.scopeId ? repo.getUser(query.scopeId) : Promise.resolve(null),
  ]);

  const primaryOrg = orgs[0];
  const orgById = new Map(orgs.map((o) => [o.orgId, o]));
  const buById = new Map(bus.map((b) => [b.buId, b]));
  const teamById = new Map(teams.map((t) => [t.teamId, t]));

  const scopeRes = resolveReportScope(
    query,
    authUser,
    {
      teamBuId: (teamId) => teamById.get(teamId)?.buId,
      person: (userId) => (targetPerson?.userId === userId ? targetPerson : undefined),
      defaultScopeId: (type) =>
        type === 'org'
          ? (primaryOrg?.orgId ?? 'org-enterprise')
          : type === 'bu'
            ? (bus[0]?.buId ?? '')
            : type === 'team'
              ? (teams[0]?.teamId ?? '')
              : '',
    },
    {
      widerThanTeam: 'narrow',
      messages: {
        widerThanTeam: 'Team managers can only view deep-dive analytics for their own team',
        otherTeam: 'Team managers cannot inspect another team deep-dive analytics',
        personOutsideTeam: 'Team managers can only inspect users belonging to their own team',
        otherUnit: 'BU admins can only view deep-dive analytics for their own business unit',
        teamOutsideUnit: 'BU admins can only inspect teams belonging to their own business unit',
        personOutsideUnit: 'BU admins can only inspect users belonging to their own business unit',
      },
    },
  );
  if (!scopeRes.allowed) {
    reply.code(403).send({ error: scopeRes.error, code: scopeRes.code });
    return null;
  }

  const { scopeType, narrowed } = scopeRes;
  let scopeId = scopeRes.scopeId;
  let scopeName = scopeId;

  if (scopeType === 'org') {
    const org = orgById.get(scopeId) ?? primaryOrg;
    if (org) {
      scopeId = org.orgId;
      scopeName = org.name;
    }
  } else if (scopeType === 'bu') {
    const bu = buById.get(scopeId);
    if (!bu) {
      reply.code(404).send({ error: `Business unit '${scopeId}' not found`, code: 'NOT_FOUND' });
      return null;
    }
    scopeName = bu.name;
  } else if (scopeType === 'team') {
    const team = teamById.get(scopeId);
    if (!team) {
      reply.code(404).send({ error: `Team '${scopeId}' not found`, code: 'NOT_FOUND' });
      return null;
    }
    scopeName = team.name;
  } else {
    const person = targetPerson?.userId === scopeId ? targetPerson : await repo.getUser(scopeId);
    if (!person) {
      reply.code(404).send({ error: `User '${scopeId}' not found`, code: 'NOT_FOUND' });
      return null;
    }
    scopeName = person.displayName || person.email;
  }

  const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
  const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay ?? 1);
  const effectiveRange: UsageTimeRange =
    query.range ?? (query.from || query.to ? 'custom' : defaultRange);
  const win = resolveUsageWindow(
    { range: effectiveRange, month: query.month, from: query.from, to: query.to },
    now,
    timeZone,
    billingCycleStartDay,
  );

  const currentMonth = getMonthKey(now, timeZone, billingCycleStartDay);
  const [yr, mo] = currentMonth.split('-').map(Number);
  const billingMonth =
    query.month ??
    (effectiveRange === 'mtd'
      ? currentMonth
      : effectiveRange === 'last_month'
        ? new Date(Date.UTC(yr, mo - 2, 1)).toISOString().slice(0, 7)
        : null);

  const filter: DeepDiveFilter = {
    sinceIso: win.sinceIso,
    untilIso: win.untilIso,
    orgId: scopeType === 'org' ? scopeId : undefined,
    buId: scopeType === 'bu' ? scopeId : undefined,
    teamId: scopeType === 'team' ? scopeId : undefined,
    userId: scopeType === 'user' ? scopeId : undefined,
    provider: cleanProvider(query.provider),
    modelId: query.modelId,
    clientSurface: query.clientSurface,
    repoSlug: query.repoSlug,
    projectTag: query.projectTag,
    workflowType: query.workflowType,
    search: query.search,
    sortBy: query.sortBy,
    page: query.page,
    pageSize: query.pageSize,
  };

  let catalogPromise: Promise<Map<string, ModelCatalogEntry>> | null = null;
  return {
    now,
    authUser,
    role,
    opsSettings,
    timeZone,
    billingCycleStartDay,
    orgs,
    bus,
    teams,
    scope: {
      scopeType,
      scopeId,
      scopeName,
      ...(narrowed ? { clamped: true } : {}),
    },
    range: effectiveRange,
    month: billingMonth,
    sinceIso: win.sinceIso,
    untilIso: win.untilIso,
    todayKey: win.todayKey,
    dayKeys: win.dayKeys,
    filter,
    catalogById: () => (catalogPromise ??= repo.listModels().then(buildCatalogMap)),
  };
}

function makeDefaultRunwayPolicy(scopeType: ScopeType, scopeId: string): BudgetPolicy {
  return {
    policyId: `fallback-${scopeType}-${scopeId}`,
    scopeType,
    scopeId,
    monthlyUsdLimit: scopeType === 'user' ? 100 : scopeType === 'team' ? 2000 : 10000,
    monthlyUncapped: false,
    dailyUsdLimit: null,
    alertPct1: DEFAULT_BUDGET_THRESHOLDS.alertPct1,
    alertPct2: DEFAULT_BUDGET_THRESHOLDS.alertPct2,
    downgradePct: DEFAULT_BUDGET_THRESHOLDS.downgradePct,
    hardStopPct: DEFAULT_BUDGET_THRESHOLDS.hardStopPct,
    downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
    tempTopupUsd: 0,
    tempTopupExpiresAt: null,
    resetTimezone: 'UTC',
    enforcementMode: 'enforce',
    updatedBy: null,
    updatedAt: new Date(0).toISOString(),
  };
}

function computeRunwayRowFromPolicy(params: {
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  parentId: string | null;
  parentName: string | null;
  costCenter: string | null;
  policy: BudgetPolicy;
  mtdSpendUsd: number;
  trailing7dSpendUsd: number;
  activeUsersCount: number;
  requestCount: number;
  daysElapsed: number;
  daysRemaining: number;
  todayKey: string;
  now: Date;
}): BudgetRunwayRow {
  const { policy, mtdSpendUsd, trailing7dSpendUsd, daysElapsed, daysRemaining, todayKey, now } =
    params;
  const monthlyUncapped = Boolean(policy.monthlyUncapped);
  const baseLimitUsd = policy.monthlyUsdLimit;
  const activeTopupUsd = computeActiveTopupUsd(policy, now);
  const effectiveLimitUsd = monthlyUncapped ? 0 : computeEffectiveLimitUsd(policy, now);
  const utilizationPct = monthlyUncapped ? 0 : computeUtilizationPct(mtdSpendUsd, effectiveLimitUsd);
  const status = computeBudgetStatus(utilizationPct, policy);
  const dailyBurnRateUsd = roundUsd(mtdSpendUsd / Math.max(1, daysElapsed));
  const trailing7dBurnRateUsd = roundUsd(
    trailing7dSpendUsd / Math.max(1, Math.min(7, daysElapsed)),
  );
  const pace = trailing7dBurnRateUsd > 0 ? trailing7dBurnRateUsd : dailyBurnRateUsd;
  const projectedEomUsd = roundUsd(mtdSpendUsd + pace * daysRemaining);
  const projectedOverrunUsd = monthlyUncapped
    ? 0
    : roundUsd(Math.max(0, projectedEomUsd - effectiveLimitUsd));
  const remainingUsd = monthlyUncapped
    ? null
    : roundUsd(Math.max(0, effectiveLimitUsd - mtdSpendUsd));

  let daysToDowngrade: number | null = null;
  let daysToHardStop: number | null = null;
  let projectedDowngradeDate: string | null = null;
  let projectedHardStopDate: string | null = null;

  if (!monthlyUncapped && effectiveLimitUsd > 0 && pace > 0) {
    const dgTarget = effectiveLimitUsd * (policy.downgradePct / 100);
    const hsTarget = effectiveLimitUsd * (policy.hardStopPct / 100);
    if (mtdSpendUsd >= dgTarget) {
      daysToDowngrade = 0;
      projectedDowngradeDate = todayKey;
    } else {
      const dToDg = (dgTarget - mtdSpendUsd) / pace;
      daysToDowngrade = roundTo(dToDg, 1);
      if (dToDg <= daysRemaining) {
        projectedDowngradeDate = addDaysToDateKey(todayKey, Math.ceil(dToDg));
      }
    }
    if (mtdSpendUsd >= hsTarget) {
      daysToHardStop = 0;
      projectedHardStopDate = todayKey;
    } else {
      const dToHs = (hsTarget - mtdSpendUsd) / pace;
      daysToHardStop = roundTo(dToHs, 1);
      if (dToHs <= daysRemaining) {
        projectedHardStopDate = addDaysToDateKey(todayKey, Math.ceil(dToHs));
      }
    }
  }

  let risk: BudgetRunwayRisk;
  if (monthlyUncapped) {
    risk = 'uncapped';
  } else if (utilizationPct >= policy.hardStopPct || (effectiveLimitUsd <= 0 && mtdSpendUsd > 0)) {
    risk = 'exhausted';
  } else if (
    utilizationPct >= policy.downgradePct ||
    (daysToHardStop !== null && daysToHardStop <= 3) ||
    (effectiveLimitUsd > 0 && projectedEomUsd > effectiveLimitUsd * 1.15)
  ) {
    risk = 'critical';
  } else if (
    utilizationPct >= policy.alertPct1 ||
    (effectiveLimitUsd > 0 && projectedEomUsd > effectiveLimitUsd)
  ) {
    risk = 'warning';
  } else {
    risk = 'healthy';
  }

  return {
    scopeType: params.scopeType,
    scopeId: params.scopeId,
    scopeName: params.scopeName,
    parentId: params.parentId,
    parentName: params.parentName,
    costCenter: params.costCenter,
    mtdSpendUsd: roundUsd(mtdSpendUsd),
    baseLimitUsd: roundUsd(baseLimitUsd),
    activeTopupUsd: roundUsd(activeTopupUsd),
    effectiveLimitUsd: roundUsd(effectiveLimitUsd),
    monthlyUncapped,
    utilizationPct: roundPct(utilizationPct, 1),
    downgradePct: policy.downgradePct,
    hardStopPct: policy.hardStopPct,
    enforcementMode: (policy.enforcementMode ?? 'enforce') as BudgetEnforcementMode,
    status,
    risk,
    dailyBurnRateUsd,
    trailing7dBurnRateUsd,
    remainingUsd,
    projectedEomUsd,
    projectedOverrunUsd,
    daysToDowngrade,
    daysToHardStop,
    projectedDowngradeDate,
    projectedHardStopDate,
    activeUsersCount: params.activeUsersCount,
    requestCount: params.requestCount,
  };
}

/**
 * Evaluates percentage-based (`alertPct`, `downgradePct`, `hardStopPct`) Guardrails backtest
 * against BigQuery's bounded per-user spend distribution joined with SQL `budget_policies`.
 */
function evaluateBqPctBacktest(
  userDist: readonly BigQueryGovernanceUserSpendRow[],
  policies: readonly BudgetPolicy[],
  bt: GovernanceBacktestOptions,
  now: Date,
): ThresholdBacktestResult {
  const policyByUser = new Map(
    policies.filter((p) => p.scopeType === 'user').map((p) => [p.scopeId, p]),
  );
  const alertFactor = (bt.alertPct ?? bt.downgradePct ?? 90) / 100;
  const dgFactor = (bt.downgradePct ?? 90) / 100;
  const hsFactor = (bt.hardStopPct ?? 100) / 100;

  let totalRequestsEvaluated = 0;
  let totalUsersEvaluated = 0;
  let impactedRequestsCount = 0;
  let impactedUsersCount = 0;
  let wouldDowngradeUsersCount = 0;
  let wouldBlockUsersCount = 0;
  let impactedSpendUsd = 0;
  let estimatedSavingsUsd = 0;

  for (const row of userDist) {
    totalUsersEvaluated += 1;
    totalRequestsEvaluated += row.requestCount;
    const pol = policyByUser.get(row.userId);
    const uncapped = Boolean(pol?.monthlyUncapped) && bt.monthlyCapUsd == null;
    if (uncapped) continue;

    const effLimit =
      bt.monthlyCapUsd != null
        ? bt.monthlyCapUsd
        : pol
          ? computeEffectiveLimitUsd(pol, now)
          : 100;
    if (effLimit <= 0) continue;

    const hitAlert = bt.alertPct != null && row.totalUsd >= effLimit * alertFactor;
    const hitDg = row.totalUsd >= effLimit * dgFactor;
    const hitBlock = row.totalUsd >= effLimit * hsFactor;
    if (hitDg) wouldDowngradeUsersCount += 1;
    if (hitBlock) {
      wouldBlockUsersCount += 1;
      impactedRequestsCount += row.requestCount;
      impactedSpendUsd += row.totalUsd;
      estimatedSavingsUsd += Math.max(0, row.totalUsd - effLimit * hsFactor);
    }
    if (hitAlert || hitDg || hitBlock) {
      impactedUsersCount += 1;
    }
  }

  return {
    simulatedDailyCapUsd: bt.dailyCapUsd ?? null,
    simulatedMonthlyCapUsd: bt.monthlyCapUsd ?? null,
    simulatedMaxInputTokens: bt.maxInputTokens ?? null,
    simulatedMaxCostPerRequestUsd: bt.maxCostPerRequestUsd ?? null,
    totalRequestsEvaluated,
    totalUsersEvaluated,
    impactedRequestsCount,
    impactedRequestsPct:
      totalRequestsEvaluated > 0
        ? roundPct((impactedRequestsCount / totalRequestsEvaluated) * 100, 1)
        : 0,
    impactedUsersCount,
    impactedUsersPct:
      totalUsersEvaluated > 0
        ? roundPct((impactedUsersCount / totalUsersEvaluated) * 100, 1)
        : 0,
    impactedSpendUsd: roundUsd(impactedSpendUsd),
    estimatedSavingsUsd: roundUsd(estimatedSavingsUsd),
    wouldDowngradeUsersCount,
    wouldBlockUsersCount,
  };
}

/**
 * Registers all 8 Stage 3 push-down Deep-Dive Analytics endpoints.
 * Every endpoint dispatches strictly to SQLite/PostgreSQL push-down queries (`services.repo`) or
 * BigQuery push-down queries (`services.bqTelemetry`) — NEVER calling `getUsageAnalyticsBuckets`.
 */
export function registerDeepDiveRoutes(app: FastifyInstance, services: AppServices): void {
  // 1. Sessions Deep-Dive (conversation-level cost, turns, tools, cache hit & latency)
  app.get('/api/v1/analytics/deep-dive/sessions', async (req, reply) => {
    const query = parseOrReply(SessionsQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const ctx = await resolveDeepDiveContext(req, reply, services, query, '30d');
    if (!ctx) return;

    const useBq = services.bqTelemetry.isFinOpsEnabled;
    let data;
    if (useBq) {
      const catalogById = await ctx.catalogById();
      const bqRes = await services.bqTelemetry.getDeepDiveSessions(ctx.filter, {
        timeZone: ctx.timeZone,
        catalogById,
      });
      const buNameById = new Map(ctx.bus.map((b) => [b.buId, b.name]));
      const teamNameById = new Map(ctx.teams.map((t) => [t.teamId, t.name]));
      const pageUserIds = [...new Set(bqRes.items.map((r) => r.userId).filter(Boolean))];
      const users =
        pageUserIds.length > 0
          ? await services.repo.listUsersByIdsOrEmails({ userIds: pageUserIds })
          : [];
      const userNameById = new Map(users.map((u) => [u.userId, u.displayName || u.email]));
      data = {
        ...bqRes,
        items: bqRes.items.map((row) => ({
          ...row,
          displayName: userNameById.get(row.userId) ?? row.displayName,
          buName: buNameById.get(row.buId) ?? row.buName,
          teamName: teamNameById.get(row.teamId) ?? row.teamName,
        })),
      };
    } else {
      data = await services.repo.getDeepDiveSessions(ctx.filter, ctx.timeZone);
    }

    const response: DeepDiveSessionsResponse = {
      generatedAt: ctx.now.toISOString(),
      timezone: ctx.timeZone,
      source: useBq ? 'bigquery' : 'sql',
      range: ctx.range,
      month: ctx.month,
      sinceIso: ctx.sinceIso,
      untilIso: ctx.untilIso,
      scope: ctx.scope,
      summary: data.summary,
      items: data.items,
      total: data.total,
      page: data.page,
      pageSize: data.pageSize,
      totalPages: data.totalPages,
    };
    return response;
  });

  // Average cost of a session by its length, over every session in scope
  app.get('/api/v1/analytics/deep-dive/session-lengths', async (req, reply) => {
    const query = parseOrReply(BaseDeepDiveQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const ctx = await resolveDeepDiveContext(req, reply, services, query, '30d');
    if (!ctx) return;
    const [rows, catalog] = await Promise.all([
      services.bqTelemetry.isFinOpsEnabled
        ? services.bqTelemetry.getSessionLengths(ctx.filter)
        : services.repo.getSessionLengths(ctx.filter),
      ctx.catalogById(),
    ]);
    return {
      scope: ctx.scope,
      buckets: SESSION_LENGTH_BUCKETS.map((b) => b.label),
      rows: rows.map((r) => ({
        ...r,
        displayName: catalog.get(r.modelId)?.displayName ?? r.modelId,
        totalUsd: roundUsd(r.totalUsd),
      })),
    };
  });

  // Cost, tokens and typical response time of each model at each effort level
  app.get('/api/v1/analytics/deep-dive/model-efforts', async (req, reply) => {
    const query = parseOrReply(BaseDeepDiveQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const ctx = await resolveDeepDiveContext(req, reply, services, query, '30d');
    if (!ctx) return;
    const [rows, catalog] = await Promise.all([
      services.bqTelemetry.isFinOpsEnabled
        ? services.bqTelemetry.getModelEfforts(ctx.filter)
        : services.repo.getModelEfforts(ctx.filter),
      ctx.catalogById(),
    ]);
    return {
      scope: ctx.scope,
      rows: rows.map((r) => ({
        ...r,
        displayName: catalog.get(r.modelId)?.displayName ?? r.modelId,
        avgCostUsd: roundUsd(r.avgCostUsd),
        avgTokens: Math.round(r.avgTokens),
        typicalMs: Math.round(r.typicalMs),
      })),
    };
  });

  // People and spend per unit or team over the last billing months
  app.get('/api/v1/analytics/deep-dive/team-months', async (req, reply) => {
    const query = parseOrReply(TeamMonthsQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const ctx = await resolveDeepDiveContext(req, reply, services, query, 'mtd');
    if (!ctx) return;
    const level = ctx.scope.scopeType === 'org' ? query.level : 'team';
    const months = recentMonths(ctx.now, ctx.timeZone, ctx.billingCycleStartDay, TEAM_MONTHS);
    const starts = months.map(({ month, startIso }) => ({ month, startIso }));
    const filter: DeepDiveFilter = {
      ...ctx.filter,
      sinceIso: months[0].startIso,
      untilIso: getLocalMidnightIsoInTz(addDaysToDateKey(getDateKeyInTz(ctx.now, ctx.timeZone), 1), ctx.timeZone),
    };
    const rows = services.bqTelemetry.isFinOpsEnabled
      ? await services.bqTelemetry.getScopeMonths(filter, level, starts)
      : await services.repo.getScopeMonths(filter, level, starts);
    const names = new Map(
      level === 'bu'
        ? ctx.bus.map((b) => [b.buId, b.name] as const)
        : ctx.teams.map((t) => [t.teamId, t.name] as const),
    );
    const totals = new Map<string, number>();
    for (const r of rows) totals.set(r.scopeId, (totals.get(r.scopeId) ?? 0) + r.totalUsd);
    const known = [...totals.keys()].filter((id) => names.has(id) && (totals.get(id) ?? 0) > 0);
    const shown = known.sort((a, b) => (totals.get(b) ?? 0) - (totals.get(a) ?? 0)).slice(0, MOST_TEAM_LINES);
    return {
      scope: ctx.scope,
      level,
      /** The last month is not over yet. */
      months: months.map((m) => m.month),
      total: known.length,
      items: shown.map((id) => ({
        scopeId: id,
        scopeName: names.get(id) ?? id,
        months: rows
          .filter((r) => r.scopeId === id && r.activeUsers > 0)
          .sort((a, b) => a.month.localeCompare(b.month))
          .map((r) => ({ month: r.month, activeUsers: r.activeUsers, totalUsd: roundUsd(r.totalUsd) })),
      })),
    };
  });

  // Running total of this billing month against the two before it
  app.get('/api/v1/analytics/deep-dive/month-pace', async (req, reply) => {
    const query = parseOrReply(BaseDeepDiveQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const ctx = await resolveDeepDiveContext(req, reply, services, query, 'mtd');
    if (!ctx) return;
    const todayKey = getDateKeyInTz(ctx.now, ctx.timeZone);
    const months = recentMonths(ctx.now, ctx.timeZone, ctx.billingCycleStartDay, PACE_MONTHS);
    const filter: DeepDiveFilter = {
      ...ctx.filter,
      sinceIso: months[0].startIso,
      untilIso: getLocalMidnightIsoInTz(addDaysToDateKey(todayKey, 1), ctx.timeZone),
    };
    const rows = services.bqTelemetry.isFinOpsEnabled
      ? await services.bqTelemetry.getDaySpend(filter, ctx.timeZone)
      : await services.repo.getDaySpend(filter, ctx.timeZone);
    const byDay = new Map(rows.map((r) => [r.day, r.totalUsd]));
    return {
      scope: ctx.scope,
      currentMonth: months[months.length - 1].month,
      months: months
        .map((m) => {
          let sum = 0;
          const runningUsd: number[] = [];
          for (let i = 0; i < m.days; i += 1) {
            const day = addDaysToDateKey(m.startDate, i);
            if (day > todayKey) break;
            sum += byDay.get(day) ?? 0;
            runningUsd.push(roundUsd(sum));
          }
          return { month: m.month, startDate: m.startDate, days: m.days, runningUsd };
        })
        // A month without spend was before the first request, so it is not a flat line at zero.
        .filter((m) => (m.runningUsd[m.runningUsd.length - 1] ?? 0) > 0),
    };
  });

  // 2. Attribution Deep-Dive (byRepo, byProject, byWorkflow, workflowTrend & tagging coverage)
  app.get('/api/v1/analytics/deep-dive/attribution', async (req, reply) => {
    const query = parseOrReply(AttributionQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const ctx = await resolveDeepDiveContext(req, reply, services, query, '30d');
    if (!ctx) return;

    const dimension: AttributionDimension = query.dimension;
    const useBq = services.bqTelemetry.isFinOpsEnabled;
    let data;
    if (useBq) {
      const catalogById = await ctx.catalogById();
      const bqRes = await services.bqTelemetry.getDeepDiveAttribution(
        { ...ctx.filter, dimension },
        { timeZone: ctx.timeZone, dimension, catalogById },
      );
      const teamNameById = new Map(ctx.teams.map((t) => [t.teamId, t.name]));
      const enrichRow = <T extends { topTeamName?: string | null }>(row: T): T => ({
        ...row,
        topTeamName: row.topTeamName ? (teamNameById.get(row.topTeamName) ?? row.topTeamName) : null,
      });
      data = {
        ...bqRes,
        byRepo: bqRes.byRepo.map(enrichRow),
        byProject: bqRes.byProject.map(enrichRow),
        byWorkflow: bqRes.byWorkflow.map(enrichRow),
        items: bqRes.items.map(enrichRow),
      };
    } else {
      data = await services.repo.getDeepDiveAttribution({ ...ctx.filter, dimension }, ctx.timeZone);
    }

    const response: DeepDiveAttributionResponse = {
      generatedAt: ctx.now.toISOString(),
      timezone: ctx.timeZone,
      source: useBq ? 'bigquery' : 'sql',
      range: ctx.range,
      month: ctx.month,
      sinceIso: ctx.sinceIso,
      untilIso: ctx.untilIso,
      scope: ctx.scope,
      dimension: data.dimension,
      coverage: data.coverage,
      byRepo: data.byRepo,
      byProject: data.byProject,
      byWorkflow: data.byWorkflow,
      workflowTrend: data.workflowTrend,
      items: data.items,
      total: data.total,
      page: data.page,
      pageSize: data.pageSize,
      totalPages: data.totalPages,
    };
    return response;
  });

  // 3. Governance Deep-Dive (downgrade transitions, scope actions, error pareto, long-context offenders & live Guardrails LimitBar backtest)
  app.get('/api/v1/analytics/deep-dive/governance', async (req, reply) => {
    const query = parseOrReply(GovernanceQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const ctx = await resolveDeepDiveContext(req, reply, services, query, '30d');
    if (!ctx) return;

    const hasBacktest =
      query.alertPct !== undefined ||
      query.downgradePct !== undefined ||
      query.hardStopPct !== undefined ||
      query.dailyCapUsd !== undefined ||
      query.monthlyCapUsd !== undefined ||
      query.maxInputTokens !== undefined ||
      query.maxCostPerRequestUsd !== undefined;

    const backtest: GovernanceBacktestOptions | null = hasBacktest
      ? {
          alertPct: query.alertPct ?? null,
          downgradePct: query.downgradePct ?? null,
          hardStopPct: query.hardStopPct ?? null,
          dailyCapUsd: query.dailyCapUsd ?? null,
          monthlyCapUsd: query.monthlyCapUsd ?? null,
          maxInputTokens: query.maxInputTokens ?? null,
          maxCostPerRequestUsd: query.maxCostPerRequestUsd ?? null,
        }
      : null;

    const useBq = services.bqTelemetry.isFinOpsEnabled;
    let data;
    if (useBq) {
      const catalogById = await ctx.catalogById();
      const bqRes = await services.bqTelemetry.getDeepDiveGovernance(
        ctx.filter,
        backtest,
        ctx.timeZone,
        { catalogById },
      );
      const buNameById = new Map(ctx.bus.map((b) => [b.buId, b.name]));
      const teamNameById = new Map(ctx.teams.map((t) => [t.teamId, t.name]));
      const offenderIds = [...new Set(bqRes.longContextOffenders.map((o) => o.userId).filter(Boolean))];
      const [offenderUsers, policies] = await Promise.all([
        offenderIds.length > 0
          ? services.repo.listUsersByIdsOrEmails({ userIds: offenderIds })
          : Promise.resolve([]),
        backtest && !bqRes.thresholdBacktest
          ? services.repo.listBudgetPolicies()
          : Promise.resolve([]),
      ]);
      const userNameById = new Map(offenderUsers.map((u) => [u.userId, u.displayName || u.email]));

      const resolvedBacktest =
        bqRes.thresholdBacktest ??
        (backtest
          ? evaluateBqPctBacktest(bqRes.userSpendDistribution, policies, backtest, ctx.now)
          : null);

      data = {
        summary: bqRes.summary,
        downgradeTransitions: bqRes.downgradeTransitions,
        scopeActions: bqRes.scopeActions,
        errorCodePareto: bqRes.errorCodePareto,
        longContextOffenders: bqRes.longContextOffenders.map((row) => ({
          ...row,
          displayName: userNameById.get(row.userId) ?? row.displayName,
          buName: buNameById.get(row.buId) ?? row.buName,
          teamName: teamNameById.get(row.teamId) ?? row.teamName,
        })),
        thresholdBacktest: resolvedBacktest,
      };
    } else {
      data = await services.repo.getDeepDiveGovernance(ctx.filter, backtest, ctx.timeZone);
    }

    const response: DeepDiveGovernanceResponse = {
      generatedAt: ctx.now.toISOString(),
      timezone: ctx.timeZone,
      source: useBq ? 'bigquery' : 'sql',
      range: ctx.range,
      month: ctx.month,
      sinceIso: ctx.sinceIso,
      untilIso: ctx.untilIso,
      scope: ctx.scope,
      summary: data.summary,
      downgradeTransitions: data.downgradeTransitions,
      scopeActions: data.scopeActions,
      errorCodePareto: data.errorCodePareto,
      longContextOffenders: data.longContextOffenders,
      thresholdBacktest: data.thresholdBacktest,
    };
    return response;
  });

  // 4. Reliability & SLO Deep-Dive (supports range=1d|7d|14d|30d|90d or custom from/to)
  app.get('/api/v1/analytics/deep-dive/reliability', async (req, reply) => {
    const query = parseOrReply(ReliabilityQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const ctx = await resolveDeepDiveContext(req, reply, services, query, '14d');
    if (!ctx) return;

    const useBq = services.bqTelemetry.isFinOpsEnabled;
    let data;
    if (useBq) {
      const catalogById = await ctx.catalogById();
      data = await services.bqTelemetry.getDeepDiveReliability(
        ctx.filter,
        { timeZone: ctx.timeZone, sloTargetPct: query.sloTargetPct, catalogById },
        query.sloTargetPct,
      );
    } else {
      data = await services.repo.getDeepDiveReliability(
        ctx.filter,
        ctx.timeZone,
        query.sloTargetPct,
      );
    }

    const response: DeepDiveReliabilityResponse = {
      generatedAt: ctx.now.toISOString(),
      timezone: ctx.timeZone,
      source: useBq ? 'bigquery' : 'sql',
      range: ctx.range,
      month: ctx.month,
      sinceIso: ctx.sinceIso,
      untilIso: ctx.untilIso,
      scope: ctx.scope,
      sloTargetPct: data.sloTargetPct,
      summary: data.summary,
      sloDaily: data.sloDaily,
      byModel: data.byModel,
      bySurface: data.bySurface,
      errorCodes: data.errorCodes,
    };
    return response;
  });

  // 5. Cohort Retention & Seat Breakeven (supports granularity=week|month, optional seatPriceUsd)
  app.get('/api/v1/analytics/deep-dive/cohorts', async (req, reply) => {
    const query = parseOrReply(CohortsQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const ctx = await resolveDeepDiveContext(req, reply, services, query, '90d');
    if (!ctx) return;

    const seatPriceUsd =
      query.seatPriceUsd ??
      query.seatBenchmarkUsd ??
      ctx.opsSettings.seatBenchmarkUsdPerUser ??
      30;

    const useBq = services.bqTelemetry.isFinOpsEnabled;
    let data;
    if (useBq) {
      const userCounts = await services.repo.countUsersByTeamAndStatus({
        orgId: ctx.filter.orgId,
        buId: ctx.filter.buId,
        teamId: ctx.filter.teamId,
        userId: ctx.filter.userId,
      });
      const provisionedUsers = userCounts
        .filter((r) => r.status === 'active')
        .reduce((acc, r) => acc + r.count, 0);
      data = await services.bqTelemetry.getDeepDiveCohorts(ctx.filter, seatPriceUsd, {
        granularity: query.granularity,
        timeZone: ctx.timeZone,
        provisionedUsers,
      });
    } else {
      data = await services.repo.getDeepDiveCohorts(ctx.filter, seatPriceUsd, {
        granularity: query.granularity,
        timeZone: ctx.timeZone,
      });
    }

    const response: CohortRetentionResponse = {
      generatedAt: ctx.now.toISOString(),
      timezone: ctx.timeZone,
      source: useBq ? 'bigquery' : 'sql',
      range: ctx.range,
      month: ctx.month,
      sinceIso: ctx.sinceIso,
      untilIso: ctx.untilIso,
      scope: ctx.scope,
      granularity: data.granularity,
      seatBenchmarkUsd: data.seatBenchmarkUsd,
      summary: data.summary,
      cohorts: data.cohorts,
      stickiness: data.stickiness,
      seatBreakevenBins: data.seatBreakevenBins,
    };
    return response;
  });

  // 6. Budget Runway Deep-Dive (supports level=bu|team|user, pagination, sorted by earliest projected exhaustion)
  app.get('/api/v1/analytics/deep-dive/runway', async (req, reply) => {
    const query = parseOrReply(RunwayQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const ctx = await resolveDeepDiveContext(req, reply, services, query, 'mtd');
    if (!ctx) return;

    const requestedLevel = query.level ?? query.targetScopeType;
    if (ctx.role === 'team_manager' && (requestedLevel === 'bu' || requestedLevel === 'org')) {
      return reply.code(403).send({
        error: 'Team managers can only view runway at team or user level',
        code: 'FORBIDDEN_TEAM_SCOPE',
      });
    }
    if (ctx.role === 'bu_admin' && requestedLevel === 'org') {
      return reply.code(403).send({
        error: 'BU admins can only view runway at BU, team, or user level',
        code: 'FORBIDDEN_BU_SCOPE',
      });
    }

    const targetScopeType: ScopeType =
      requestedLevel ?? (ctx.scope.scopeType === 'user' ? 'user' : 'team');
    const billingMonth =
      query.billingMonth ??
      query.month ??
      getMonthKey(ctx.now, ctx.timeZone, ctx.billingCycleStartDay);
    const bounds = getBillingMonthBounds(billingMonth, ctx.billingCycleStartDay);
    const monthStartIso = getLocalMidnightIsoInTz(bounds.startDate, ctx.timeZone);
    const monthEndIso = getLocalMidnightIsoInTz(bounds.nextStartDate, ctx.timeZone);
    const trailing7dDate = addDaysToDateKey(ctx.todayKey, -6);
    const trailing7dSinceIso = [
      monthStartIso,
      getLocalMidnightIsoInTz(trailing7dDate, ctx.timeZone),
    ].sort()[1];
    const elapsedRaw =
      Math.floor(
        (Date.parse(`${ctx.todayKey}T00:00:00Z`) - Date.parse(`${bounds.startDate}T00:00:00Z`)) /
          86_400_000,
      ) + 1;
    const daysElapsed = Math.max(1, Math.min(bounds.days, Number.isFinite(elapsedRaw) ? elapsedRaw : 1));
    const daysRemaining = Math.max(0, bounds.days - daysElapsed);

    const enforcedBuId =
      ctx.role === 'bu_admin' || ctx.role === 'team_manager'
        ? ctx.authUser?.buId
        : undefined;
    const enforcedTeamId =
      ctx.role === 'team_manager' ? ctx.authUser?.teamId : undefined;

    let scopeUserRecord: User | null = null;
    if (ctx.filter.userId && targetScopeType !== 'user') {
      scopeUserRecord = await services.repo.getUser(ctx.filter.userId);
    }
    const effectiveRunwayBuId =
      enforcedBuId ?? ctx.filter.buId ?? scopeUserRecord?.buId ?? undefined;
    const effectiveRunwayTeamId =
      enforcedTeamId ?? ctx.filter.teamId ?? scopeUserRecord?.teamId ?? undefined;

    const runwayFilter = {
      ...ctx.filter,
      buId: effectiveRunwayBuId,
      teamId: effectiveRunwayTeamId,
      sinceIso: monthStartIso,
      untilIso: monthEndIso,
      targetScopeType,
      billingMonth,
      billingCycleStartDay: ctx.billingCycleStartDay,
      todayKey: ctx.todayKey,
      trailing7dSinceIso,
      sortBy: query.sortBy,
      page: query.page,
      pageSize: query.pageSize,
    };

    const useBq = services.bqTelemetry.isFinOpsEnabled;
    let data: Omit<BudgetRunwayResponse, 'generatedAt' | 'timezone' | 'source' | 'scope'>;

    if (useBq) {
      const [bqRes, policies] = await Promise.all([
        services.bqTelemetry.getDeepDiveRunway(
          {
            ...runwayFilter,
            monthStartIso,
            daysElapsed,
            daysInMonth: bounds.days,
            // Fetch full bounded page for BQ enrichment when sorting by policy exhaustion
            page: 1,
            pageSize: targetScopeType === 'user' ? 200 : 100,
          },
          {
            targetScopeType,
            billingMonth,
            monthStartIso,
            trailing7dSinceIso,
            daysElapsed,
            daysInMonth: bounds.days,
            timeZone: ctx.timeZone,
          },
        ),
        services.repo.listBudgetPolicies(),
      ]);

      const policyByKey = new Map(policies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]));
      const orgNameById = new Map(ctx.orgs.map((o) => [o.orgId, o.name]));
      const buNameById = new Map(ctx.bus.map((b) => [b.buId, b.name]));
      const teamNameById = new Map(ctx.teams.map((t) => [t.teamId, t.name]));
      const searchNeedle = query.search?.trim().toLowerCase() || null;

      let rows: BudgetRunwayRow[] = [];
      if (targetScopeType === 'bu') {
        const byId = new Map<string, BigQueryRunwayScopeRollup>(bqRes.byBu.map((r) => [r.scopeId, r]));
        const teamBuId = effectiveRunwayTeamId
          ? (ctx.teams.find((t) => t.teamId === effectiveRunwayTeamId)?.buId ?? '__none__')
          : null;
        const scopedBus = ctx.bus.filter(
          (b) =>
            (!ctx.filter.orgId || b.orgId === ctx.filter.orgId) &&
            (!effectiveRunwayBuId || b.buId === effectiveRunwayBuId) &&
            (!teamBuId || b.buId === teamBuId),
        );
        rows = scopedBus
          .filter(
            (b) =>
              !searchNeedle ||
              b.name.toLowerCase().includes(searchNeedle) ||
              b.buId.toLowerCase().includes(searchNeedle) ||
              (b.costCenter?.toLowerCase().includes(searchNeedle) ?? false),
          )
          .map((b) => {
            const sp = byId.get(b.buId);
            const pol = policyByKey.get(`bu:${b.buId}`) ?? makeDefaultRunwayPolicy('bu', b.buId);
            return computeRunwayRowFromPolicy({
              scopeType: 'bu',
              scopeId: b.buId,
              scopeName: b.name,
              parentId: b.orgId,
              parentName: orgNameById.get(b.orgId) ?? null,
              costCenter: b.costCenter,
              policy: pol,
              mtdSpendUsd: sp?.mtdSpendUsd ?? 0,
              trailing7dSpendUsd: sp?.trailing7dSpendUsd ?? 0,
              activeUsersCount: sp?.activeUsersCount ?? 0,
              requestCount: sp?.requestCount ?? 0,
              daysElapsed,
              daysRemaining,
              todayKey: ctx.todayKey,
              now: ctx.now,
            });
          });
      } else if (targetScopeType === 'team') {
        const byId = new Map<string, BigQueryRunwayScopeRollup>(bqRes.byTeam.map((r) => [r.scopeId, r]));
        const scopedTeams = ctx.teams.filter(
          (t) =>
            (!ctx.filter.orgId || t.orgId === ctx.filter.orgId) &&
            (!effectiveRunwayBuId || t.buId === effectiveRunwayBuId) &&
            (!effectiveRunwayTeamId || t.teamId === effectiveRunwayTeamId),
        );
        rows = scopedTeams
          .filter(
            (t) =>
              !searchNeedle ||
              t.name.toLowerCase().includes(searchNeedle) ||
              t.teamId.toLowerCase().includes(searchNeedle),
          )
          .map((t) => {
            const sp = byId.get(t.teamId);
            const pol = policyByKey.get(`team:${t.teamId}`) ?? makeDefaultRunwayPolicy('team', t.teamId);
            return computeRunwayRowFromPolicy({
              scopeType: 'team',
              scopeId: t.teamId,
              scopeName: t.name,
              parentId: t.buId,
              parentName: buNameById.get(t.buId) ?? null,
              costCenter: null,
              policy: pol,
              mtdSpendUsd: sp?.mtdSpendUsd ?? 0,
              trailing7dSpendUsd: sp?.trailing7dSpendUsd ?? 0,
              activeUsersCount: sp?.activeUsersCount ?? 0,
              requestCount: sp?.requestCount ?? 0,
              daysElapsed,
              daysRemaining,
              todayKey: ctx.todayKey,
              now: ctx.now,
            });
          });
      } else {
        const userIds = bqRes.topUsers.map((u) => u.scopeId).filter(Boolean);
        const users =
          userIds.length > 0
            ? await services.repo.listUsersByIdsOrEmails({ userIds })
            : [];
        const userById = new Map(users.map((u) => [u.userId, u]));
        rows = bqRes.topUsers
          .map((u) => {
            const matched = userById.get(u.scopeId);
            const tid = matched?.teamId ?? u.parentId ?? '';
            const pol =
              policyByKey.get(`user:${u.scopeId}`) ?? makeDefaultRunwayPolicy('user', u.scopeId);
            return computeRunwayRowFromPolicy({
              scopeType: 'user',
              scopeId: u.scopeId,
              scopeName: matched?.displayName || matched?.email || u.userEmail || u.scopeId,
              parentId: tid || null,
              parentName: tid ? (teamNameById.get(tid) ?? null) : null,
              costCenter: null,
              policy: pol,
              mtdSpendUsd: u.mtdSpendUsd,
              trailing7dSpendUsd: u.trailing7dSpendUsd,
              activeUsersCount: u.requestCount > 0 ? 1 : 0,
              requestCount: u.requestCount,
              daysElapsed,
              daysRemaining,
              todayKey: ctx.todayKey,
              now: ctx.now,
            });
          })
          .filter(
            (r) =>
              !searchNeedle ||
              r.scopeName.toLowerCase().includes(searchNeedle) ||
              r.scopeId.toLowerCase().includes(searchNeedle),
          );
      }

      const sortBy = query.sortBy;
      rows.sort((a, b) => {
        if (sortBy === 'mtdSpendUsd' || sortBy === 'spend') return b.mtdSpendUsd - a.mtdSpendUsd;
        if (sortBy === 'projectedOverrunUsd' || sortBy === 'overrun') {
          return b.projectedOverrunUsd - a.projectedOverrunUsd || b.utilizationPct - a.utilizationPct;
        }
        if (sortBy === 'dailyBurnRateUsd' || sortBy === 'burn') {
          return b.trailing7dBurnRateUsd - a.trailing7dBurnRateUsd || b.mtdSpendUsd - a.mtdSpendUsd;
        }
        if (sortBy === 'utilizationPct') {
          return b.utilizationPct - a.utilizationPct || b.mtdSpendUsd - a.mtdSpendUsd;
        }
        const da = a.daysToHardStop ?? Number.POSITIVE_INFINITY;
        const db = b.daysToHardStop ?? Number.POSITIVE_INFINITY;
        return da - db || b.utilizationPct - a.utilizationPct || b.mtdSpendUsd - a.mtdSpendUsd;
      });

      const offset = (query.page - 1) * query.pageSize;
      const total = rows.length;
      data = {
        billingMonth,
        daysElapsed,
        daysRemaining,
        daysInMonth: bounds.days,
        targetScopeType,
        summary: {
          totalScopes: total,
          exhaustedCount: rows.filter((r) => r.risk === 'exhausted').length,
          criticalCount: rows.filter((r) => r.risk === 'critical').length,
          warningCount: rows.filter((r) => r.risk === 'warning').length,
          healthyCount: rows.filter((r) => r.risk === 'healthy').length,
          uncappedCount: rows.filter((r) => r.risk === 'uncapped').length,
          totalMtdSpendUsd: roundUsd(rows.reduce((s, r) => s + r.mtdSpendUsd, 0)),
          totalEffectiveLimitUsd: roundUsd(rows.reduce((s, r) => s + r.effectiveLimitUsd, 0)),
          totalProjectedEomUsd: roundUsd(rows.reduce((s, r) => s + r.projectedEomUsd, 0)),
          totalProjectedOverrunUsd: roundUsd(rows.reduce((s, r) => s + r.projectedOverrunUsd, 0)),
        },
        items: rows.slice(offset, offset + query.pageSize),
        total,
        page: query.page,
        pageSize: query.pageSize,
        totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
      };
    } else {
      data = await services.repo.getDeepDiveRunway(runwayFilter, ctx.timeZone);
    }

    const response: BudgetRunwayResponse = {
      generatedAt: ctx.now.toISOString(),
      timezone: ctx.timeZone,
      source: useBq ? 'bigquery' : 'sql',
      billingMonth: data.billingMonth,
      daysElapsed: data.daysElapsed,
      daysRemaining: data.daysRemaining,
      daysInMonth: data.daysInMonth,
      scope: ctx.scope,
      targetScopeType: data.targetScopeType,
      summary: data.summary,
      items: data.items,
      total: data.total,
      page: data.page,
      pageSize: data.pageSize,
      totalPages: data.totalPages,
    };
    return response;
  });

  // 7. Side-by-Side Scope Comparison (supports scopeType=bu|team, scopeIds up to 6, months=6|12 or range)
  app.get('/api/v1/analytics/deep-dive/compare', async (req, reply) => {
    const query = parseOrReply(CompareQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const roleCheck = enforceNonDeveloperRole(req, reply);
    if (!roleCheck.allowed) return;
    const { authUser, role } = roleCheck;

    const { repo } = services;
    const now = new Date();
    const [opsSettings, bus, teams] = await Promise.all([
      repo.getOpsSettings(),
      repo.listBusinessUnits(),
      repo.listTeams(),
    ]);

    const buById = new Map(bus.map((b) => [b.buId, b]));
    const teamById = new Map(teams.map((t) => [t.teamId, t]));
    const compareScopeType: 'bu' | 'team' = query.scopeType;

    // Strict RBAC validation for multi-scope comparison
    if (role === 'team_manager' && authUser) {
      if (compareScopeType === 'bu') {
        return reply.code(403).send({
          error: 'Team managers cannot compare business units',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
      if (query.scopeIds.some((id) => id !== authUser.teamId)) {
        return reply.code(403).send({
          error: 'Team managers can only inspect their own team',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
    } else if (role === 'bu_admin' && authUser) {
      if (compareScopeType === 'bu') {
        if (query.scopeIds.some((id) => id !== authUser.buId)) {
          return reply.code(403).send({
            error: 'BU admins cannot compare other business units',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
      } else {
        const outside = query.scopeIds.some((id) => teamById.get(id)?.buId !== authUser.buId);
        if (outside) {
          return reply.code(403).send({
            error: 'BU admins can only compare teams within their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
      }
    }

    let scopeIds = query.scopeIds;
    if (scopeIds.length === 0) {
      if (compareScopeType === 'bu') {
        scopeIds =
          role === 'bu_admin' && authUser
            ? [authUser.buId]
            : bus.slice(0, 6).map((b) => b.buId);
      } else {
        scopeIds =
          role === 'team_manager' && authUser
            ? [authUser.teamId]
            : role === 'bu_admin' && authUser
              ? teams
                  .filter((t) => t.buId === authUser.buId)
                  .slice(0, 6)
                  .map((t) => t.teamId)
              : teams.slice(0, 6).map((t) => t.teamId);
      }
    }

    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay ?? 1);
    const todayKey = getDateKeyInTz(now, timeZone);

    let effectiveRange: UsageTimeRange;
    let sinceIso: string;
    let untilIso: string;
    let billingMonth: string | null = query.month ?? null;

    if (query.months !== undefined && !query.range && !query.month && !query.from && !query.to) {
      effectiveRange = query.months >= 12 ? '12m' : 'custom';
      const startKey = addDaysToDateKey(todayKey, -(query.months * 30 - 1));
      sinceIso = getLocalMidnightIsoInTz(startKey, timeZone);
      untilIso = getLocalMidnightIsoInTz(addDaysToDateKey(todayKey, 1), timeZone);
    } else {
      effectiveRange = query.range ?? (query.from || query.to ? 'custom' : '30d');
      const win = resolveUsageWindow(
        { range: effectiveRange, month: query.month, from: query.from, to: query.to },
        now,
        timeZone,
        billingCycleStartDay,
      );
      sinceIso = win.sinceIso;
      untilIso = win.untilIso;
      const currentMonth = getMonthKey(now, timeZone, billingCycleStartDay);
      const [yr, mo] = currentMonth.split('-').map(Number);
      billingMonth =
        query.month ??
        (effectiveRange === 'mtd'
          ? currentMonth
          : effectiveRange === 'last_month'
            ? new Date(Date.UTC(yr, mo - 2, 1)).toISOString().slice(0, 7)
            : null);
    }

    const filter: DeepDiveFilter = {
      sinceIso,
      untilIso,
      buId: role === 'bu_admin' && authUser ? authUser.buId : undefined,
      teamId: role === 'team_manager' && authUser ? authUser.teamId : undefined,
      provider: cleanProvider(query.provider),
      modelId: query.modelId,
      clientSurface: query.clientSurface,
      repoSlug: query.repoSlug,
      projectTag: query.projectTag,
      workflowType: query.workflowType,
    };

    const useBq = services.bqTelemetry.isFinOpsEnabled;
    let data: { days: string[]; scorecards: CompareScopeScorecard[]; series: CompareScopeSeries[] };

    if (useBq) {
      const [models, policies, userCounts] = await Promise.all([
        repo.listModels(),
        repo.listBudgetPolicies(),
        repo.countUsersByTeamAndStatus({
          buId: filter.buId,
          teamId: filter.teamId,
        }),
      ]);
      const catalogById = buildCatalogMap(models);
      const bqRes = await services.bqTelemetry.getDeepDiveCompare(
        filter,
        compareScopeType,
        scopeIds,
        query.months,
        { timeZone, catalogById },
      );

      const policyByKey = new Map(policies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]));
      const activeByTeam = new Map<string, number>();
      const activeByBu = new Map<string, number>();
      for (const row of userCounts) {
        if (row.status !== 'active') continue;
        activeByTeam.set(row.teamId, (activeByTeam.get(row.teamId) ?? 0) + row.count);
        const buId = teamById.get(row.teamId)?.buId;
        if (buId) {
          activeByBu.set(buId, (activeByBu.get(buId) ?? 0) + row.count);
        }
      }

      const nameOf = (sid: string) =>
        compareScopeType === 'bu'
          ? (buById.get(sid)?.name ?? sid)
          : (teamById.get(sid)?.name ?? sid);

      data = {
        days: bqRes.days,
        scorecards: bqRes.scorecards.map((card) => {
          const pol = policyByKey.get(`${compareScopeType}:${card.scopeId}`);
          const monthlyUncapped = Boolean(pol?.monthlyUncapped);
          const effectiveLimitUsd =
            pol && !monthlyUncapped ? roundUsd(computeEffectiveLimitUsd(pol, now)) : null;
          const utilizationPct =
            effectiveLimitUsd !== null && effectiveLimitUsd > 0
              ? roundPct(computeUtilizationPct(card.totalUsd, effectiveLimitUsd), 1)
              : null;
          const provisioned =
            compareScopeType === 'bu'
              ? (activeByBu.get(card.scopeId) ?? card.activeUsersCount)
              : (activeByTeam.get(card.scopeId) ?? card.activeUsersCount);
          const adoptionRatePct =
            provisioned > 0
              ? roundPct(Math.min(100, (card.activeUsersCount / provisioned) * 100), 1)
              : 0;
          return {
            ...card,
            scopeName: nameOf(card.scopeId),
            costCenter: compareScopeType === 'bu' ? (buById.get(card.scopeId)?.costCenter ?? null) : null,
            effectiveLimitUsd,
            monthlyUncapped,
            utilizationPct,
            provisionedUsersCount: provisioned,
            adoptionRatePct,
          };
        }),
        series: bqRes.series.map((s) => ({
          ...s,
          scopeName: nameOf(s.scopeId),
        })),
      };
    } else {
      data = await repo.getDeepDiveCompare(filter, compareScopeType, scopeIds, query.months, timeZone);
    }

    const response: CompareScopesResponse = {
      generatedAt: now.toISOString(),
      timezone: timeZone,
      source: useBq ? 'bigquery' : 'sql',
      range: effectiveRange,
      month: billingMonth,
      sinceIso,
      untilIso,
      days: data.days,
      scorecards: data.scorecards,
      series: data.series,
    };
    return response;
  });

  // 8. Tool & Agent Deep-Dive Diagnostics (partition-pruned BQ diagnostics or SQLite/PG push-down)
  app.get('/api/v1/analytics/tools/deep-dive', async (req, reply) => {
    const query = parseOrReply(ToolDeepDiveQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const ctx = await resolveDeepDiveContext(req, reply, services, query, '30d');
    if (!ctx) return;

    const useBq = services.bqTelemetry.isToolUsageEnabled;
    let data;
    if (useBq) {
      const catalogById = await ctx.catalogById();
      const bqRes = await services.bqTelemetry.getToolDeepDiveDiagnostics(ctx.filter, {
        timeZone: ctx.timeZone,
        catalogById,
      });
      const teamNameById = new Map(ctx.teams.map((t) => [t.teamId, t.name]));
      const loopUserIds = [...new Set(bqRes.retryLoops.map((r) => r.userId).filter(Boolean))];
      const users =
        loopUserIds.length > 0
          ? await services.repo.listUsersByIdsOrEmails({ userIds: loopUserIds })
          : [];
      const userNameById = new Map(users.map((u) => [u.userId, u.displayName || u.email]));
      data = {
        ...bqRes,
        retryLoops: bqRes.retryLoops.map((row) => ({
          ...row,
          displayName: userNameById.get(row.userId) ?? row.displayName,
          teamName: teamNameById.get(row.teamId) ?? row.teamName,
        })),
      };
    } else {
      data = await services.repo.getToolDeepDiveDiagnostics(ctx.filter, ctx.timeZone);
    }

    const response: ToolDeepDiveDiagnosticsResponse = {
      generatedAt: ctx.now.toISOString(),
      timezone: ctx.timeZone,
      source: useBq ? 'bigquery' : 'sql',
      range: ctx.range,
      month: ctx.month,
      sinceIso: ctx.sinceIso,
      untilIso: ctx.untilIso,
      scope: ctx.scope,
      coverage: data.coverage,
      mcpQuadrant: data.mcpQuadrant,
      toolErrorCodes: data.toolErrorCodes,
      retryLoops: data.retryLoops,
      schemaBloat: data.schemaBloat,
      languageUsage: data.languageUsage,
      terminationReasons: data.terminationReasons,
      modelToolMatrix: data.modelToolMatrix,
    };
    return response;
  });
}
