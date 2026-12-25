import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  FORECAST_HISTORY_DAYS,
  SERIES_KINDS,
  UsageAnalyticsQuerySchema,
  addDaysToDateKey,
  clientSurfaceSpellings,
  computeEffectiveLimitUsd,
  describeSecurityFinding,
  forecastMonthEnd,
  getBillingMonthBounds,
  getRoleCapabilities,
  normalizeClientSurface,
  pickPrimarySecurityFindingCode,
  resolveModelAlias,
  usageCostUsd,
  type AccessSummary,
  ADMIN_CHANGE_KINDS,
  adminChangeKindOf,
  type ActivitySeries,
  type AdminChangeKind,
  type AlertsByDaySeries,
  type ChildSpendRow,
  type ChildVendorRow,
  type FindingSeries,
  type KindSpendRow,
  type ModelCatalogEntry,
  type OpsSettings,
  type OutcomeSeries,
  type PeopleSpread,
  type PersonSpendRow,
  type PromptLengths,
  type ScopeType,
  type SeriesKind,
  type SeriesResponse,
  type SpendByModelDaySeries,
  type TelemetrySourceId,
  type TopupsByDaySeries,
  type User,
  type UserRole,
  type WeekHours,
} from '@agy/shared';
import type { UsageAnalyticsBucketRow } from '../db/repository.js';
import {
  buildPromptLengthsFromGroups,
  buildSpendByModelDaySeries,
  type OutcomeGroupRow,
  type RequestOutcome,
  type SeriesFilter,
  type SpendGroupKey,
  type SpendGroupRow,
} from '../db/seriesQueries.js';
import {
  getDateKeyInTz,
  getLocalMidnightIsoInTz,
  getMonthKey,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import { resolveUsageWindow } from '../services/telemetryAggregator.js';
import { inferProvider, isInternalPreFlightProbe } from './analytics.js';
import {
  getAuthenticatedUser,
  makeFallbackPolicy,
  parseOrReply,
  resolveReportScope,
  type AppServices,
} from './context.js';

const MAX_PEOPLE = 100;
const TOP_PEOPLE = 12;
const MAX_NAMES_PER_ROLE = 50;
const HOUR_MS = 3_600_000;

/** `a,b`, or the same name more than once in the address. */
const listParam = z.preprocess((raw) => {
  const parts = Array.isArray(raw) ? raw : [raw];
  const items = parts
    .flatMap((part) => (typeof part === 'string' ? part.split(',') : []))
    .map((item) => item.trim())
    .filter(Boolean);
  return [...new Set(items)];
}, z.array(z.string().max(128)));

const OptionalFilterParam = z
  .string()
  .trim()
  .max(128)
  .transform((v) => (v === '' || v.toLowerCase() === 'all' ? undefined : v))
  .optional();

const SeriesQuerySchema = UsageAnalyticsQuerySchema.pick({
  scopeType: true,
  scopeId: true,
  range: true,
  month: true,
  from: true,
  to: true,
  source: true,
})
  .extend({
    month: z
      .string()
      .trim()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Must be YYYY-MM')
      .optional(),
    provider: UsageAnalyticsQuerySchema.shape.provider.optional(),
    modelId: OptionalFilterParam,
    clientSurface: z
      .string()
      .trim()
      .max(64)
      .transform((v) => (v === '' || v.toLowerCase() === 'all' ? undefined : v))
      .optional(),
    repoSlug: OptionalFilterParam,
    projectTag: OptionalFilterParam,
    workflowType: z
      .string()
      .trim()
      .max(64)
      .transform((v) => (v === '' || v.toLowerCase() === 'all' ? undefined : v))
      .optional(),
    include: listParam.pipe(z.array(z.enum(SERIES_KINDS)).min(1, 'Name at least one breakdown')),
    userIds: listParam.pipe(z.array(z.string()).max(MAX_PEOPLE, `At most ${MAX_PEOPLE} people`)),
  })
  .refine(
    (q) =>
      !q.include.includes('spend_by_person') || q.userIds.length > 0 || q.scopeType === 'user',
    { message: 'Name the people for spend_by_person', path: ['userIds'] },
  );

/** Who may read a breakdown. Breakdowns that are not listed are open to every role but developer. */
const READERS: Partial<Record<SeriesKind, (role: UserRole) => boolean>> = {
  findings_by_day: (role) => getRoleCapabilities(role).canViewSocPromptAudit,
  access_summary: (role) => getRoleCapabilities(role).canViewRolesMatrix,
  topups_by_day: (role) => role !== 'security_auditor',
};

const roundUsd = (usd: number): number => Number(usd.toFixed(6));

const sum = (values: Iterable<number>): number => {
  let total = 0;
  for (const v of values) total += v;
  return total;
};

/** Everything a breakdown needs to know about the request. */
interface SeriesContext {
  services: AppServices;
  now: Date;
  role: UserRole;
  opsSettings: OpsSettings;
  timeZone: string;
  billingCycleStartDay: number;
  scopeType: ScopeType;
  scopeId: string;
  /** The person, when the scope is a person. */
  person: User | null;
  userIds: string[];
  days: string[];
  todayKey: string;
  sinceIso: string;
  untilIso: string;
  /** From where the usage report reads, which decides whether the gateway has any records at all. */
  usageSinceIso: string;
  /** Whether any requested breakdown needs hourly granularity (only `week_hours`). */
  includeHourly: boolean;
  source: TelemetrySourceId;
  scopeFilter: Pick<SeriesFilter, 'orgId' | 'buId' | 'teamId' | 'userId'>;
  extraFilter: Pick<
    SeriesFilter,
    'provider' | 'modelId' | 'clientSurface' | 'repoSlug' | 'projectTag' | 'workflowType'
  >;
  catalogById: () => Promise<Map<string, ModelCatalogEntry>>;
  directUsage: (sinceIso: string) => ReturnType<typeof readDirectUsage>;
}

const gatewayRecords = (services: AppServices) =>
  services.bqTelemetry.isFinOpsEnabled ? services.bqTelemetry : services.repo;

// ---------------------------------------------------------------------------
// Spend
// ---------------------------------------------------------------------------

/** Calls made straight to Vertex AI, when their log is connected. */
async function readDirectUsage(ctx: Omit<SeriesContext, 'directUsage'>, sinceIso: string) {
  const { services, opsSettings } = ctx;
  const vertexDirectTable = (
    opsSettings.bqAgyVertexDirectTable ||
    services.config.bqAgyVertexDirectTable ||
    ''
  ).trim();
  const vertexAuditTable = (
    opsSettings.bqAgyVertexAuditTable ||
    services.config.bqAgyVertexAuditTable ||
    ''
  ).trim();
  if (!vertexDirectTable && !vertexAuditTable) return { buckets: [], dayHours: [] };

  const [orgs, users, catalogById] = await Promise.all([
    services.repo.listOrganizations(),
    services.repo.listUsers(),
    ctx.catalogById(),
  ]);
  const { buckets, dayHours = [] } = await services.bqTelemetry.getDirectVertexPaygBuckets({
    sinceIso,
    untilIso: ctx.untilIso,
    includeHourly: ctx.includeHourly,
    timeZone: ctx.timeZone,
    vertexDirectTable,
    vertexAuditTable,
    users: users.filter((u) => {
      if (ctx.scopeType === 'user') return u.userId === ctx.scopeId;
      if (ctx.scopeType === 'team') return u.teamId === ctx.scopeId;
      return ctx.scopeType === 'bu' ? u.buId === ctx.scopeId : true;
    }),
    primaryOrgId: orgs[0]?.orgId ?? 'org-enterprise',
    catalogById,
    filter: ctx.scopeFilter,
  });
  return { buckets, dayHours };
}

/**
 * Spend for each combination of the chosen columns. It covers the same sources as the usage report,
 * so the two add up to the same total: requests through the gateway, or the gateway's own daily
 * totals when no request was recorded, and calls made straight to Vertex AI.
 */
async function readSpend(
  ctx: SeriesContext,
  groupBy: readonly SpendGroupKey[],
  options: { sinceIso?: string; people?: readonly string[] } = {},
): Promise<SpendGroupRow[]> {
  const { services, timeZone } = ctx;
  const sinceIso = options.sinceIso ?? ctx.sinceIso;
  const records = gatewayRecords(services);
  // People are looked up by name, wherever they worked when they made the request.
  const filter: SeriesFilter = options.people
    ? { userIds: options.people, ...ctx.extraFilter, sinceIso, untilIso: ctx.untilIso }
    : { ...ctx.scopeFilter, ...ctx.extraFilter, sinceIso, untilIso: ctx.untilIso };
  const includeGateway = ctx.source !== 'antigravity_direct';
  const includeDirect = ctx.source !== 'custom_logs' && ctx.source !== 'litellm';
  const [rows, direct] = await Promise.all([
    includeGateway ? records.getSpendGroups(filter, groupBy, timeZone) : Promise.resolve([]),
    includeDirect ? ctx.directUsage(sinceIso) : Promise.resolve({ buckets: [], dayHours: [] }),
  ]);

  let others: UsageAnalyticsBucketRow[] = direct.buckets;
  if (
    includeGateway &&
    ctx.source !== 'custom_logs' &&
    rows.length === 0 &&
    !options.people &&
    ctx.scopeType === 'org' &&
    services.litellmClient.isRemote
  ) {
    const [any] = await records.getSpendGroups(
      { ...ctx.scopeFilter, ...ctx.extraFilter, sinceIso: ctx.usageSinceIso },
      [],
      timeZone,
    );
    if (!any || any.requestCount === 0) {
      const daily = await services.litellmClient.getNativeDailyActivityBuckets({
        startDate: getDateKeyInTz(new Date(sinceIso), timeZone),
        endDate: ctx.todayKey,
        primaryOrgId: ctx.scopeId,
      });
      others = [
        ...others,
        ...daily.buckets.map((b) => ({
          ...b,
          hasSettledCost: b.hasSettledCost ?? b.estimatedUsd > 0,
        })),
      ];
    }
  }
  if (others.length === 0) return rows;

  const catalogById = await ctx.catalogById();
  const from = getDateKeyInTz(new Date(sinceIso), timeZone);
  const to = getDateKeyInTz(new Date(Date.parse(ctx.untilIso) - 1), timeZone);
  const people = options.people ? new Set(options.people) : null;
  const surfaceSpellings = ctx.extraFilter.clientSurface
    ? new Set(clientSurfaceSpellings(ctx.extraFilter.clientSurface))
    : null;
  const hasAttributionFilter = Boolean(
    (ctx.extraFilter.repoSlug && ctx.extraFilter.repoSlug !== 'unattributed') ||
      (ctx.extraFilter.projectTag && ctx.extraFilter.projectTag !== 'unattributed') ||
      (ctx.extraFilter.workflowType && ctx.extraFilter.workflowType !== 'unattributed'),
  );
  return [
    ...rows,
    ...others
      .filter((b) => {
        if (b.usageDate < from || b.usageDate > to || isInternalPreFlightProbe(b)) return false;
        if (people && !people.has(b.userId)) return false;
        if (hasAttributionFilter) return false;
        if (ctx.extraFilter.provider && inferProvider(b.servedModel, catalogById) !== ctx.extraFilter.provider) {
          return false;
        }
        if (
          ctx.extraFilter.modelId &&
          b.servedModel !== ctx.extraFilter.modelId &&
          b.requestedModel !== ctx.extraFilter.modelId
        ) {
          return false;
        }
        if (surfaceSpellings) {
          const norm = (b.clientSurface || 'antigravity').trim().toLowerCase().replace(/_/g, '-');
          if (!surfaceSpellings.has(norm)) return false;
        }
        return true;
      })
      .map((b) => ({
        usageDate: b.usageDate,
        buId: b.buId,
        teamId: b.teamId,
        userId: b.userId,
        servedModel: b.servedModel,
        clientSurface: b.clientSurface,
        requestCount: b.requestCount,
        spendUsd: usageCostUsd(b, catalogById),
      })),
  ];
}

function addTo<K>(map: Map<K, number>, key: K, value: number): void {
  map.set(key, (map.get(key) ?? 0) + value);
}

/** The name of a unit or team that has spend but is not in the organization any more. */
function nameOfMissing(type: 'bu' | 'team', id: string): string {
  const what = type === 'bu' ? 'unit' : 'team';
  return id === 'litellm-native' || id.endsWith('-unassigned-direct')
    ? `Not linked to a ${what}`
    : `Removed ${what}`;
}

async function readSpendByChild(ctx: SeriesContext): Promise<ChildSpendRow[]> {
  if (ctx.scopeType === 'user') return [];
  const { services, timeZone, todayKey, billingCycleStartDay } = ctx;
  const { repo } = services;
  const showsToday = ctx.days.at(-1) === todayKey;
  const month = getBillingMonthBounds(
    getMonthKey(ctx.now, timeZone, billingCycleStartDay),
    billingCycleStartDay,
  );
  // The outlook needs the days before the month as well, to know the pace.
  const historyFrom = [addDaysToDateKey(todayKey, -FORECAST_HISTORY_DAYS), month.startDate].sort()[0];
  const sinceIso = showsToday
    ? [ctx.sinceIso, getLocalMidnightIsoInTz(historyFrom, timeZone)].sort()[0]
    : ctx.sinceIso;

  const [rows, units, teams, policies] = await Promise.all([
    readSpend(ctx, ['day', 'bu', 'team'], { sinceIso }),
    repo.listBusinessUnits(),
    repo.listTeams(),
    repo.listBudgetPolicies(),
  ]);
  const policyByKey = new Map(policies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]));

  const spendByUnit = new Map<string, Map<string, number>>();
  const spendByTeam = new Map<string, Map<string, number>>();
  const unitOfTeam = new Map(teams.map((t) => [t.teamId, t.buId]));
  const daySpend = (groups: Map<string, Map<string, number>>, id: string) => {
    let days = groups.get(id);
    if (!days) groups.set(id, (days = new Map()));
    return days;
  };
  for (const r of rows) {
    addTo(daySpend(spendByUnit, r.buId), r.usageDate, r.spendUsd);
    addTo(daySpend(spendByTeam, r.teamId), r.usageDate, r.spendUsd);
    if (!unitOfTeam.has(r.teamId)) unitOfTeam.set(r.teamId, r.buId);
  }

  const daysElapsed =
    Math.round((Date.parse(todayKey) - Date.parse(month.startDate)) / 86_400_000) + 1;
  const isLastDay = daysElapsed >= month.days;
  const downgradesAreOn = ctx.opsSettings.autoDowngradeEnabled !== false;

  const toRow = (
    scopeType: 'bu' | 'team',
    scopeId: string,
    scopeName: string,
    parentId: string | null,
  ): ChildSpendRow => {
    const byDay =
      (scopeType === 'bu' ? spendByUnit : spendByTeam).get(scopeId) ?? new Map<string, number>();
    const policy =
      policyByKey.get(`${scopeType}:${scopeId}`) ?? makeFallbackPolicy(scopeType, scopeId);
    const capUsd = policy.monthlyUncapped ? null : computeEffectiveLimitUsd(policy, ctx.now);
    const values = ctx.days.map((day) => byDay.get(day) ?? 0);
    const row: ChildSpendRow = {
      scopeType,
      scopeId,
      scopeName,
      parentId,
      values: values.map(roundUsd),
      totalUsd: roundUsd(sum(values)),
      capUsd,
      projectedEndUsd: null,
      cheaperFrom: null,
      stopsOn: null,
    };
    const history = [...byDay].filter(([day, usd]) => day < todayKey && usd > 0).length;
    // The same rule as the month summary on Home: a forecast from one day says nothing.
    if (!showsToday || (!isLastDay && (daysElapsed <= 2 || history < 2))) return row;

    const outlook = forecastMonthEnd({
      dailySpend: Array.from(byDay, ([date, spendUsd]) => ({ date, spendUsd })),
      todayKey,
      monthStartDate: month.startDate,
      nextMonthStartDate: month.nextStartDate,
      monthlyCapUsd: capUsd,
      downgradePct: policy.downgradePct,
      hardStopPct: policy.hardStopPct,
    });
    row.projectedEndUsd = outlook.projectedEomUsd;
    if (policy.enforcementMode !== 'shadow') {
      if (downgradesAreOn) row.cheaperFrom = outlook.projectedDowngradeDate;
      row.stopsOn = outlook.projectedHardStopDate;
    }
    return row;
  };

  const inScope = {
    units: ctx.scopeType === 'org' ? units.filter((u) => u.orgId === ctx.scopeId) : [],
    teams: teams.filter((t) =>
      ctx.scopeType === 'org'
        ? t.orgId === ctx.scopeId
        : ctx.scopeType === 'bu'
          ? t.buId === ctx.scopeId
          : t.teamId === ctx.scopeId,
    ),
  };
  const bySpend = (a: ChildSpendRow, b: ChildSpendRow) =>
    b.totalUsd - a.totalUsd || a.scopeName.localeCompare(b.scopeName);
  const complete = (
    type: 'bu' | 'team',
    known: ChildSpendRow[],
    groups: Map<string, unknown>,
  ): ChildSpendRow[] => {
    const seen = new Set(known.map((r) => r.scopeId));
    const missing = [...groups.keys()]
      .filter((id) => !seen.has(id))
      .map((id) =>
        toRow(type, id, nameOfMissing(type, id), type === 'team' ? (unitOfTeam.get(id) ?? null) : null),
      )
      .filter((r) => r.totalUsd > 0);
    return [...known, ...missing].sort(bySpend);
  };

  const teamRows =
    ctx.scopeType === 'team'
      ? inScope.teams.map((t) => toRow('team', t.teamId, t.name, t.buId))
      : complete(
          'team',
          inScope.teams.map((t) => toRow('team', t.teamId, t.name, t.buId)),
          spendByTeam,
        );
  if (ctx.scopeType !== 'org') return teamRows;
  return [
    ...complete(
      'bu',
      inScope.units.map((u) => toRow('bu', u.buId, u.name, null)),
      spendByUnit,
    ),
    ...teamRows,
  ];
}

async function readSpendByPerson(ctx: SeriesContext): Promise<PersonSpendRow[]> {
  const people = ctx.userIds.length > 0 ? ctx.userIds : [ctx.scopeId];
  const rows = await readSpend(ctx, ['day', 'user'], { people });
  const byPerson = new Map(people.map((id) => [id, new Map<string, number>()]));
  for (const r of rows) {
    const days = byPerson.get(r.userId);
    if (days) addTo(days, r.usageDate, r.spendUsd);
  }
  return people.map((userId) => {
    const byDay = byPerson.get(userId)!;
    const values = ctx.days.map((day) => byDay.get(day) ?? 0);
    return { userId, values: values.map(roundUsd), totalUsd: roundUsd(sum(values)) };
  });
}

/** Spend per day for each model or client app. Different spellings of the same one are added up. */
async function readSpendByKind(ctx: SeriesContext, kind: 'model' | 'app'): Promise<KindSpendRow[]> {
  const rows = await readSpend(ctx, ['day', kind]);
  const byId = new Map<string, Map<string, number>>();
  for (const r of rows) {
    if (r.spendUsd <= 0) continue;
    const id =
      kind === 'model'
        ? resolveModelAlias(r.servedModel)
        : normalizeClientSurface(r.clientSurface || 'antigravity');
    let days = byId.get(id);
    if (!days) byId.set(id, (days = new Map()));
    addTo(days, r.usageDate, r.spendUsd);
  }
  return [...byId]
    .map(([id, byDay]) => {
      const values = ctx.days.map((day) => byDay.get(day) ?? 0);
      return { id, values: values.map(roundUsd), totalUsd: roundUsd(sum(values)) };
    })
    .sort((a, b) => b.totalUsd - a.totalUsd);
}

async function readVendorsByChild(ctx: SeriesContext): Promise<ChildVendorRow[]> {
  const { repo } = ctx.services;
  const type = ctx.scopeType === 'org' ? 'bu' : ctx.scopeType === 'bu' ? 'team' : 'user';
  const [rows, catalogById] = await Promise.all([
    readSpend(ctx, [type, 'model']),
    ctx.catalogById(),
  ]);
  const idOf = (r: SpendGroupRow) =>
    type === 'bu' ? r.buId : type === 'team' ? r.teamId : r.userId;
  const byChild = new Map<string, Map<ChildVendorRow['vendors'][number]['provider'], number>>();
  for (const r of rows) {
    if (r.spendUsd <= 0) continue;
    const id = idOf(r);
    let vendors = byChild.get(id);
    if (!vendors) byChild.set(id, (vendors = new Map()));
    addTo(vendors, inferProvider(r.servedModel, catalogById), r.spendUsd);
  }

  const names = new Map<string, string>();
  if (type === 'bu') for (const u of await repo.listBusinessUnits()) names.set(u.buId, u.name);
  else if (type === 'team') for (const t of await repo.listTeams()) names.set(t.teamId, t.name);
  else {
    const people = await repo.listUsersByIdsOrEmails({ userIds: [...byChild.keys()] });
    for (const p of people) names.set(p.userId, p.displayName);
  }

  return [...byChild]
    .map(([scopeId, vendors]) => ({
      scopeType: type as ChildVendorRow['scopeType'],
      scopeId,
      scopeName:
        names.get(scopeId) ?? (type === 'user' ? 'Removed person' : nameOfMissing(type, scopeId)),
      totalUsd: roundUsd(sum(vendors.values())),
      vendors: [...vendors]
        .map(([provider, usd]) => ({ provider, usd: roundUsd(usd) }))
        .sort((a, b) => b.usd - a.usd),
    }))
    .sort((a, b) => b.totalUsd - a.totalUsd);
}

/** Bins on a scale where each step is a fixed ratio, wide enough that at most 48 are needed. */
export function buildSpendBins(spends: readonly number[]): PeopleSpread['bins'] {
  const positive = spends.filter((usd) => usd > 0);
  if (positive.length === 0) return [];
  const low = Math.log10(positive.reduce((a, b) => Math.min(a, b)));
  const high = Math.log10(positive.reduce((a, b) => Math.max(a, b)));
  const stepsPerDecade = [10, 5, 4, 2].find((n) => (high - low) * n <= 46) ?? 1;
  const stepOf = (usd: number) => Math.floor(Math.log10(usd) * stepsPerDecade + 1e-9);
  const first = stepOf(10 ** low);
  const edge = (step: number) => Number((10 ** (step / stepsPerDecade)).toPrecision(6));
  const bins = Array.from({ length: stepOf(10 ** high) - first + 1 }, (_, i) => ({
    fromUsd: edge(first + i),
    toUsd: edge(first + i + 1),
    count: 0,
  }));
  for (const usd of positive) {
    bins[Math.min(bins.length - 1, Math.max(0, stepOf(usd) - first))].count += 1;
  }
  return bins;
}

async function readPeopleSpread(ctx: SeriesContext): Promise<PeopleSpread> {
  const rows = await readSpend(ctx, ['user']);
  const byPerson = new Map<string, number>();
  for (const r of rows) if (r.userId) addTo(byPerson, r.userId, r.spendUsd);
  const people = [...byPerson].filter(([, usd]) => usd > 0).sort((a, b) => b[1] - a[1]);
  const spends = people.map(([, usd]) => usd);
  const middle = Math.floor(spends.length / 2);
  const median =
    spends.length === 0
      ? 0
      : spends.length % 2 === 1
        ? spends[middle]
        : (spends[middle - 1] + spends[middle]) / 2;
  const top = people.slice(0, TOP_PEOPLE);
  const names = new Map(
    (
      await ctx.services.repo.listUsersByIdsOrEmails({ userIds: top.map(([userId]) => userId) })
    ).map((u) => [u.userId, u.displayName]),
  );
  return {
    bins: buildSpendBins(spends),
    top: top.map(([userId, usd]) => ({
      userId,
      displayName: names.get(userId) ?? 'Removed person',
      spendUsd: roundUsd(usd),
    })),
    activeCount: people.length,
    medianUsd: roundUsd(median),
    totalUsd: roundUsd(sum(rows.map((r) => r.spendUsd))),
  };
}

async function readPromptLengths(ctx: SeriesContext): Promise<PromptLengths> {
  const [groups, catalogById] = await Promise.all([
    gatewayRecords(ctx.services).getPromptLengthGroups({
      ...ctx.scopeFilter,
      ...ctx.extraFilter,
      sinceIso: ctx.sinceIso,
      untilIso: ctx.untilIso,
    }),
    ctx.catalogById(),
  ]);
  return buildPromptLengthsFromGroups(groups, catalogById);
}

async function readSpendByModelDay(ctx: SeriesContext): Promise<SpendByModelDaySeries> {
  const filter: SeriesFilter = {
    ...ctx.scopeFilter,
    ...ctx.extraFilter,
    sinceIso: ctx.sinceIso,
    untilIso: ctx.untilIso,
  };
  const catalogById = await ctx.catalogById();
  if (ctx.source === 'antigravity_direct') {
    const rows = await readSpend(ctx, ['day', 'model']);
    return buildSpendByModelDaySeries(rows, ctx.days, catalogById);
  }
  const directPromise =
    ctx.source === 'custom_logs' || ctx.source === 'litellm'
      ? Promise.resolve({ buckets: [], dayHours: [] })
      : ctx.directUsage(ctx.sinceIso);
  const [series, direct] = await Promise.all([
    ctx.services.bqTelemetry.isFinOpsEnabled
      ? ctx.services.bqTelemetry.getSpendByModelDay(filter, ctx.days, ctx.timeZone, { catalogById })
      : ctx.services.repo.getSpendByModelDay(filter, ctx.days, ctx.timeZone),
    directPromise,
  ]);
  if (direct.buckets.length === 0) return series;
  const rows = await readSpend(ctx, ['day', 'model']);
  return buildSpendByModelDaySeries(rows, ctx.days, catalogById);
}

async function readAlertsByDay(ctx: SeriesContext): Promise<AlertsByDaySeries> {
  return ctx.services.repo.getAlertsByDay(
    { ...ctx.scopeFilter, sinceIso: ctx.sinceIso, untilIso: ctx.untilIso },
    ctx.days,
    ctx.timeZone,
  );
}

async function readTopupsByDay(ctx: SeriesContext): Promise<TopupsByDaySeries> {
  return ctx.services.repo.getTopupsByDay(
    { ...ctx.scopeFilter, sinceIso: ctx.sinceIso, untilIso: ctx.untilIso },
    ctx.days,
    ctx.timeZone,
  );
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

function toOutcomeSeries(
  keys: string[],
  rowAt: (index: number) => OutcomeGroupRow | undefined,
): OutcomeSeries {
  const rows = keys.map((_, i) => rowAt(i));
  const counts = (outcome: RequestOutcome) => rows.map((r) => r?.counts[outcome] ?? 0);
  return {
    keys,
    answered: counts('answered'),
    cheaper: counts('cheaper'),
    stopped: counts('stopped'),
    protected: counts('protected'),
    failed: counts('failed'),
    other: counts('other'),
    p50Ms: rows.map((r) => r?.p50Ms ?? null),
    p95Ms: rows.map((r) => r?.p95Ms ?? null),
  };
}

async function readOutcomesByDay(ctx: SeriesContext): Promise<OutcomeSeries> {
  const rows = await gatewayRecords(ctx.services).getOutcomeGroups(
    { ...ctx.scopeFilter, ...ctx.extraFilter, sinceIso: ctx.sinceIso, untilIso: ctx.untilIso },
    { by: 'day' },
    ctx.timeZone,
  );
  const byDay = new Map(rows.map((r) => [r.key, r]));
  return toOutcomeSeries(ctx.days, (i) => byDay.get(ctx.days[i]));
}

/** The start of the local hour a moment falls in. Some time zones are 30 or 45 minutes off. */
function startOfLocalHour(ms: number, timeZone: string): number {
  const minute = Number(
    new Intl.DateTimeFormat('en-US', { timeZone, minute: 'numeric' }).format(new Date(ms)),
  );
  return ms - minute * 60_000 - (ms % 60_000);
}

async function readOutcomesByHour(ctx: SeriesContext): Promise<OutcomeSeries> {
  // Whole minutes, so that people who look at the same moment share one answer.
  const nowMs = ctx.now.getTime();
  const sinceMs = Math.floor(nowMs / 60_000) * 60_000 - 24 * HOUR_MS;
  const firstHourMs = startOfLocalHour(sinceMs, ctx.timeZone);
  const keys: string[] = [];
  for (let ms = firstHourMs; ms <= nowMs; ms += HOUR_MS) keys.push(new Date(ms).toISOString());
  const rows = await gatewayRecords(ctx.services).getOutcomeGroups(
    { ...ctx.scopeFilter, ...ctx.extraFilter, sinceIso: new Date(sinceMs).toISOString() },
    { by: 'hour', firstHourMs },
  );
  const byHour = new Map(rows.map((r) => [Number(r.key), r]));
  return toOutcomeSeries(keys, (i) => byHour.get(i));
}

async function readWeekHours(ctx: SeriesContext): Promise<WeekHours> {
  const includeDirect = ctx.source !== 'custom_logs' && ctx.source !== 'litellm';
  const [rows, direct] = await Promise.all([
    ctx.source === 'antigravity_direct'
      ? Promise.resolve([])
      : gatewayRecords(ctx.services).getWeekHours(
          { ...ctx.scopeFilter, ...ctx.extraFilter, sinceIso: ctx.sinceIso, untilIso: ctx.untilIso },
          ctx.timeZone,
        ),
    includeDirect ? ctx.directUsage(ctx.sinceIso) : Promise.resolve({ buckets: [], dayHours: [] }),
  ]);
  const grid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  const costGrid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  const tokensGrid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  const p95LatencyGrid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  for (const r of rows) {
    if (grid[r.weekday]?.[r.hour] === undefined) continue;
    grid[r.weekday][r.hour] += r.requestCount;
    costGrid[r.weekday][r.hour] = roundUsd(costGrid[r.weekday][r.hour] + (r.costUsd ?? 0));
    tokensGrid[r.weekday][r.hour] += Math.round(r.totalTokens ?? 0);
    if (r.p95LatencyMs !== null && r.p95LatencyMs !== undefined) {
      p95LatencyGrid[r.weekday][r.hour] = Math.max(
        p95LatencyGrid[r.weekday][r.hour],
        Math.round(r.p95LatencyMs),
      );
    }
  }
  const inPeriod = new Set(ctx.days);
  for (const d of direct.dayHours) {
    if (!inPeriod.has(d.date)) continue;
    const wd = (new Date(`${d.date}T00:00:00Z`).getUTCDay() + 6) % 7;
    if (grid[wd]?.[d.hour] !== undefined) grid[wd][d.hour] += d.requestCount;
  }
  return { timezone: ctx.timeZone, grid, costGrid, tokensGrid, p95LatencyGrid };
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

/** Prompts with a finding, limited to the scope. Never reads the text of a prompt. */
function readFindings(ctx: SeriesContext) {
  const { bqTelemetry, repo } = ctx.services;
  return (bqTelemetry.isSocEnabled ? bqTelemetry : repo).getFindingGroups(
    {
      sinceIso: ctx.sinceIso,
      untilIso: ctx.untilIso,
      buId: ctx.scopeFilter.buId,
      teamId: ctx.scopeFilter.teamId,
      userEmail: ctx.person?.email,
    },
    ctx.timeZone,
  );
}

/** The stored list of findings: JSON, or names separated by commas in older records. */
function parseFindings(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(String);
  } catch {
    // Not JSON.
  }
  return raw
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
}

async function readFindingsByDay(ctx: SeriesContext): Promise<FindingSeries> {
  const rows = await readFindings(ctx);
  const dayIndex = new Map(ctx.days.map((day, i) => [day, i]));
  const types = new Map<string, FindingSeries['types'][number]>();
  let hiddenCount = 0;
  let blockedCount = 0;
  for (const r of rows) {
    const at = dayIndex.get(r.usageDate);
    if (at === undefined) continue;
    const blocked = r.verdict === 'BLOCKED';
    const code = pickPrimarySecurityFindingCode(parseFindings(r.findings), r.verdict);
    const key = `${code}:${blocked}`;
    let type = types.get(key);
    if (!type) {
      const { shortLabel } = describeSecurityFinding(code);
      type = {
        code,
        label: blocked ? shortLabel.replace(/^Masked/, 'Blocked') : shortLabel,
        blocked,
        values: ctx.days.map(() => 0),
      };
      types.set(key, type);
    }
    type.values[at] += r.promptCount;
    if (blocked) blockedCount += r.promptCount;
    else hiddenCount += r.promptCount;
  }
  return {
    days: ctx.days,
    types: [...types.values()].sort((a, b) => sum(b.values) - sum(a.values)),
    hiddenCount,
    blockedCount,
  };
}

/** Tells whether a budget alert or request is about something inside the scope. */
async function makeScopeTest(
  ctx: SeriesContext,
): Promise<(record: { scopeType: string; scopeId: string; userEmail: string | null }) => boolean> {
  if (ctx.scopeType === 'org') return () => true;
  if (ctx.scopeType === 'user') {
    const email = ctx.person?.email.toLowerCase();
    return (r) =>
      r.scopeType.startsWith('user') &&
      (r.scopeId === ctx.scopeId || (Boolean(email) && r.userEmail?.toLowerCase() === email));
  }
  const inTeam = ctx.scopeType === 'team';
  const [users, teams] = await Promise.all([
    ctx.services.repo.listUsers(inTeam ? { teamId: ctx.scopeId } : { buId: ctx.scopeId }),
    ctx.services.repo.listTeams(),
  ]);
  const userIds = new Set(users.map((u) => u.userId));
  const emails = new Set(users.map((u) => u.email.toLowerCase()));
  const teamIds = new Set(
    teams.filter((t) => (inTeam ? t.teamId : t.buId) === ctx.scopeId).map((t) => t.teamId),
  );
  return (r) => {
    if (r.scopeType.startsWith('bu')) return !inTeam && r.scopeId === ctx.scopeId;
    if (r.scopeType.startsWith('team')) return teamIds.has(r.scopeId);
    if (!r.scopeType.startsWith('user')) return false;
    return userIds.has(r.scopeId) || (r.userEmail !== null && emails.has(r.userEmail.toLowerCase()));
  };
}

async function readActivityByDay(ctx: SeriesContext): Promise<ActivitySeries> {
  const { repo, budgetEngine } = ctx.services;
  const can = getRoleCapabilities(ctx.role);
  const period = { sinceIso: ctx.sinceIso, untilIso: ctx.untilIso };
  const seesFindings = can.canViewSocPromptAudit;
  // Auditors have no page for budget requests.
  const seesRequests = ctx.role !== 'security_auditor';
  const seesChanges =
    can.canViewAdminAudit && (ctx.scopeType === 'org' || ctx.scopeType === 'bu');

  const [findings, alerts, liveAlerts, requests, changes, isInScope] = await Promise.all([
    seesFindings ? readFindings(ctx) : null,
    repo.listRecordStamps('alerts', period),
    budgetEngine.listRecentRedisAlerts(200),
    seesRequests ? repo.listRecordStamps('requests', period) : null,
    seesChanges
      ? repo.getAdminChangeGroups({ ...period, buId: ctx.scopeFilter.buId }, ctx.timeZone)
      : null,
    makeScopeTest(ctx),
  ]);

  const perDay = (counts: Map<string, number>) => ctx.days.map((day) => counts.get(day) ?? 0);
  const countStamps = (
    records: ReadonlyArray<{
      eventTs: string;
      scopeType: string;
      scopeId: string;
      userEmail: string | null;
    }>,
  ) => {
    const counts = new Map<string, number>();
    for (const r of records) {
      if (isInScope(r)) addTo(counts, getDateKeyInTz(new Date(r.eventTs), ctx.timeZone), 1);
    }
    return perDay(counts);
  };
  const findingCounts = new Map<string, number>();
  for (const f of findings ?? []) addTo(findingCounts, f.usageDate, f.promptCount);
  // An alert first appears in the live list and is stored a moment later.
  const stored = new Set(alerts.map((a) => a.id));
  const allAlerts = [...alerts, ...liveAlerts.filter((a) => !stored.has(a.alertId))];

  const changeCounts = new Map<string, number>();
  const kindCounts = new Map<AdminChangeKind, Map<string, number>>();
  const personCounts = new Map<string, number>();
  for (const c of changes ?? []) {
    if (!ctx.days.includes(c.usageDate)) continue;
    const kind = adminChangeKindOf(c.action);
    if (!kindCounts.has(kind)) kindCounts.set(kind, new Map());
    addTo(changeCounts, c.usageDate, c.changeCount);
    addTo(kindCounts.get(kind)!, c.usageDate, c.changeCount);
    addTo(personCounts, c.actorEmail, c.changeCount);
  }
  const topPeople = [...personCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5);
  const names = new Map(
    (await repo.listUsersByIdsOrEmails({ emails: topPeople.map(([email]) => email) })).map((u) => [
      u.email.toLowerCase(),
      u.displayName,
    ]),
  );

  return {
    days: ctx.days,
    security: findings ? perDay(findingCounts) : null,
    alerts: countStamps(allAlerts),
    requests: requests ? countStamps(requests) : null,
    changes: changes ? perDay(changeCounts) : null,
    changeKinds: changes
      ? ADMIN_CHANGE_KINDS.flatMap((kind) => {
          const counts = kindCounts.get(kind);
          return counts ? [{ kind, values: perDay(counts) }] : [];
        })
      : null,
    changePeople: changes
      ? {
          total: personCounts.size,
          top: topPeople.map(([email, count]) => ({ email, displayName: names.get(email) ?? null, count })),
        }
      : null,
  };
}

const ROLE_ORDER: readonly UserRole[] = [
  'org_admin',
  'bu_admin',
  'team_manager',
  'finops_viewer',
  'security_auditor',
  'developer',
];

/** Adds up counts under a name, largest first. */
function countBy<T extends { count: number }>(rows: readonly T[], nameOf: (row: T) => string): Array<[string, number]> {
  const totals = new Map<string, number>();
  for (const row of rows) addTo(totals, nameOf(row), row.count);
  return [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

async function readAccessSummary(ctx: SeriesContext): Promise<AccessSummary> {
  const { repo } = ctx.services;
  const { buId, teamId, userId } = ctx.scopeFilter;
  const devicesAndKeysVisible = getRoleCapabilities(ctx.role).canManageDevicesAndKeys;
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const [listed, devices, keys] = await Promise.all([
    repo.listUsers({ status: 'active', buId, teamId }),
    devicesAndKeysVisible && !userId
      ? repo.countActiveDevices({ day: ago(1), week: ago(7), month: ago(30) }, { buId, teamId })
      : [],
    devicesAndKeysVisible ? repo.listIssuedKeys({ activeOnly: true, userId }) : [],
  ]);
  const people = userId ? listed.filter((u) => u.userId === userId) : listed;

  // Weeks start on Monday, in the organization's time zone.
  const weekday = (new Date(`${ctx.todayKey}T00:00:00Z`).getUTCDay() + 6) % 7;
  const monday = addDaysToDateKey(ctx.todayKey, -weekday);
  const weeks = Array.from({ length: 6 }, (_, i) => ({
    label:
      i === 0
        ? 'This week'
        : i === 5
          ? 'Later'
          : new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(
              new Date(`${addDaysToDateKey(monday, i * 7)}T00:00:00Z`),
            ),
    count: 0,
  }));
  let keysWithoutExpiry = 0;
  const personIds = new Set(people.map((u) => u.userId));
  const isWholeOrg = ctx.scopeType === 'org';
  for (const key of keys) {
    if (!isWholeOrg && !personIds.has(key.userId)) continue;
    const expiresMs = Date.parse(key.expiresAt);
    if (!Number.isFinite(expiresMs)) {
      keysWithoutExpiry += 1;
      continue;
    }
    const day = getDateKeyInTz(new Date(expiresMs), ctx.timeZone);
    const week = Math.floor((Date.parse(day) - Date.parse(monday)) / (7 * 86_400_000));
    weeks[Math.max(0, Math.min(5, week))].count += 1;
  }

  return {
    roles: ROLE_ORDER.map((role) => {
      const members = people.filter((u) => u.role === role);
      return {
        role,
        count: members.length,
        people:
          role === 'developer'
            ? []
            : members
                .sort((a, b) => a.displayName.localeCompare(b.displayName))
                .slice(0, MAX_NAMES_PER_ROLE)
                .map((u) => ({ userId: u.userId, displayName: u.displayName })),
      };
    }),
    devicesByOs: countBy(devices, (d) => d.os).map(([os, count]) => ({ os, count })),
    devicesByVersion: countBy(devices, (d) => d.version).map(([version, count]) => ({ version, count })),
    devicesByLastSeen: (['day', 'week', 'month', 'older'] as const).map((lastSeen) => ({
      lastSeen,
      count: sum(devices.filter((d) => d.lastSeen === lastSeen).map((d) => d.count)),
    })),
    keysByWeek: devicesAndKeysVisible ? weeks : [],
    keysWithoutExpiry,
    devicesAndKeysVisible,
  };
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

type Breakdowns = Omit<
  SeriesResponse,
  'generatedAt' | 'timezone' | 'billingMonth' | 'scope' | 'days' | 'unavailable'
>;

const READ: Record<SeriesKind, (ctx: SeriesContext) => Promise<Breakdowns>> = {
  spend_by_child: async (ctx) => ({ spendByChild: await readSpendByChild(ctx) }),
  spend_by_person: async (ctx) => ({ spendByPerson: await readSpendByPerson(ctx) }),
  vendors_by_child: async (ctx) => ({ vendorsByChild: await readVendorsByChild(ctx) }),
  spend_by_model: async (ctx) => ({ spendByModel: await readSpendByKind(ctx, 'model') }),
  spend_by_model_day: async (ctx) => ({ spendByModelDay: await readSpendByModelDay(ctx) }),
  spend_by_app: async (ctx) => ({ spendByApp: await readSpendByKind(ctx, 'app') }),
  outcomes_by_day: async (ctx) => ({ outcomesByDay: await readOutcomesByDay(ctx) }),
  outcomes_by_hour: async (ctx) => ({ outcomesByHour: await readOutcomesByHour(ctx) }),
  findings_by_day: async (ctx) => ({ findingsByDay: await readFindingsByDay(ctx) }),
  activity_by_day: async (ctx) => ({ activityByDay: await readActivityByDay(ctx) }),
  alerts_by_day: async (ctx) => ({ alertsByDay: await readAlertsByDay(ctx) }),
  topups_by_day: async (ctx) => ({ topupsByDay: await readTopupsByDay(ctx) }),
  week_hours: async (ctx) => ({ weekHours: await readWeekHours(ctx) }),
  people_spread: async (ctx) => ({ peopleSpread: await readPeopleSpread(ctx) }),
  prompt_lengths: async (ctx) => ({ promptLengths: await readPromptLengths(ctx) }),
  access_summary: async (ctx) => ({ accessSummary: await readAccessSummary(ctx) }),
};

/**
 * `GET /api/v1/analytics/series`: the daily and hourly breakdowns behind the charts.
 *
 * Each breakdown is one grouped query, whatever the number of teams or people. A breakdown that
 * cannot be read is named in `unavailable`, and the others are still returned.
 */
export function registerSeriesRoutes(app: FastifyInstance, services: AppServices): void {
  app.get('/api/v1/analytics/series', async (req, reply) => {
    const query = parseOrReply(SeriesQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const authUser = getAuthenticatedUser(req);
    // Without sign-in (local development) the caller counts as an organization admin.
    const role: UserRole = authUser?.role ?? 'org_admin';
    const refused = query.include.filter((kind) => READERS[kind]?.(role) === false);
    if (role === 'developer' || refused.length > 0) {
      return reply.code(403).send({
        error:
          role === 'developer'
            ? 'Developers do not have access to organization charts'
            : `Your role cannot read: ${refused.join(', ')}`,
        code: 'FORBIDDEN_ROLE',
      });
    }

    const { repo } = services;
    const now = new Date();
    const [opsSettings, orgs, units, teams, person, people] = await Promise.all([
      repo.getOpsSettings(),
      repo.listOrganizations(),
      repo.listBusinessUnits(),
      repo.listTeams(),
      query.scopeType === 'user' && query.scopeId ? repo.getUser(query.scopeId) : null,
      query.userIds.length > 0 ? repo.listUsersByIdsOrEmails({ userIds: query.userIds }) : [],
    ]);

    const scope = resolveReportScope(query, authUser, {
      teamBuId: (teamId) => teams.find((t) => t.teamId === teamId)?.buId,
      person: (userId) => (person?.userId === userId ? person : undefined),
      defaultScopeId: (type) =>
        type === 'org'
          ? (orgs[0]?.orgId ?? 'org-enterprise')
          : type === 'bu'
            ? (units[0]?.buId ?? '')
            : type === 'team'
              ? (teams[0]?.teamId ?? '')
              : '',
    });
    if (!scope.allowed) {
      return reply.code(403).send({ error: scope.error, code: scope.code });
    }
    if (authUser && (role === 'team_manager' || role === 'bu_admin')) {
      const mayRead = new Set(
        people
          .filter((p) =>
            role === 'team_manager' ? p.teamId === authUser.teamId : p.buId === authUser.buId,
          )
          .map((p) => p.userId),
      );
      // Workloads spend under their own id, with this prefix.
      if (role === 'bu_admin' && query.userIds.some((id) => id.startsWith('sa:'))) {
        for (const sa of await repo.listServiceAccounts({ buId: authUser.buId ?? undefined })) mayRead.add(`sa:${sa.saId}`);
      }
      if (query.userIds.some((id) => !mayRead.has(id))) {
        return reply.code(403).send({
          error: `You can only see people in your own ${role === 'team_manager' ? 'team' : 'unit'}`,
          code: role === 'team_manager' ? 'FORBIDDEN_TEAM_SCOPE' : 'FORBIDDEN_BU_SCOPE',
        });
      }
    }

    const { scopeType } = scope;
    const node =
      scopeType === 'org'
        ? (orgs.find((o) => o.orgId === scope.scopeId) ?? orgs[0])
        : scopeType === 'bu'
          ? units.find((u) => u.buId === scope.scopeId)
          : scopeType === 'team'
            ? teams.find((t) => t.teamId === scope.scopeId)
            : person;
    if (!node && scopeType !== 'org') {
      const what = scopeType === 'bu' ? 'Unit' : scopeType === 'team' ? 'Team' : 'Person';
      return reply.code(404).send({ error: `${what} not found`, code: 'NOT_FOUND' });
    }
    const scopeId = scopeType === 'org' ? (orgs.find((o) => o === node)?.orgId ?? scope.scopeId) : scope.scopeId;
    const scopeName = !node ? scopeId : 'displayName' in node ? node.displayName : node.name;

    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(
      opsSettings.billingCycleStartDay ?? 1,
    );
    const currentMonth = getMonthKey(now, timeZone, billingCycleStartDay);
    const window = resolveUsageWindow(query, now, timeZone, billingCycleStartDay);
    const days = window.dayKeys.filter((day) => day <= window.todayKey);
    const [year, month] = currentMonth.split('-').map(Number);
    const billingMonth =
      query.month ??
      (query.range === 'mtd'
        ? currentMonth
        : query.range === 'last_month'
          ? new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7)
          : null);

    let catalog: Promise<Map<string, ModelCatalogEntry>> | null = null;
    const directBySince = new Map<string, ReturnType<typeof readDirectUsage>>();
    const base: Omit<SeriesContext, 'directUsage'> = {
      services,
      now,
      role,
      opsSettings,
      timeZone,
      billingCycleStartDay,
      scopeType,
      scopeId,
      person: scopeType === 'user' ? person : null,
      userIds: query.userIds,
      days,
      todayKey: window.todayKey,
      // A month that has not started yet has no days, so it must not show today's figures.
      sinceIso: days.length > 0 ? window.sinceIso : window.untilIso,
      untilIso: window.untilIso,
      usageSinceIso: [
        window.sinceIso,
        window.previousSinceIso,
        getLocalMidnightIsoInTz(addDaysToDateKey(window.todayKey, -FORECAST_HISTORY_DAYS), timeZone),
      ].sort()[0],
      includeHourly: query.include.includes('week_hours'),
      source: query.source ?? 'all',
      scopeFilter: {
        orgId: scopeType === 'org' ? scopeId : undefined,
        buId: scopeType === 'bu' ? scopeId : undefined,
        teamId: scopeType === 'team' ? scopeId : undefined,
        userId: scopeType === 'user' ? scopeId : undefined,
      },
      extraFilter: {
        provider: query.provider && query.provider !== 'all' ? query.provider : undefined,
        modelId: query.modelId,
        clientSurface: query.clientSurface,
        repoSlug: query.repoSlug,
        projectTag: query.projectTag,
        workflowType: query.workflowType,
      },
      catalogById: () =>
        (catalog ??= repo
          .listModels()
          .then((models) => new Map(models.map((m) => [resolveModelAlias(m.modelId), m])))),
    };
    const ctx: SeriesContext = {
      ...base,
      directUsage: (sinceIso) => {
        let usage = directBySince.get(sinceIso);
        if (!usage) directBySince.set(sinceIso, (usage = readDirectUsage(base, sinceIso)));
        return usage;
      },
    };

    const unavailable: SeriesKind[] = [];
    const parts = await Promise.all(
      query.include.map(async (kind) => {
        try {
          return await READ[kind](ctx);
        } catch (err) {
          req.log.warn(
            { breakdown: kind, err: err instanceof Error ? err.message : String(err) },
            'A chart breakdown could not be read',
          );
          unavailable.push(kind);
          return {};
        }
      }),
    );

    const response: SeriesResponse = {
      generatedAt: now.toISOString(),
      timezone: timeZone,
      billingMonth,
      scope: { scopeType, scopeId, scopeName },
      days,
      ...Object.assign({}, ...parts),
      unavailable,
    };
    return response;
  });
}
