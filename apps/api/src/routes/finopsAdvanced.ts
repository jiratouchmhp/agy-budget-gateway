import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CreateCommitmentPoolInputSchema,
  CreateModelPricingHistoryInputSchema,
  DisplayCurrencySchema,
  FORECAST_HISTORY_DAYS,
  ScopeTypeSchema,
  UsageTimeRangeSchema,
  addDaysToDateKey,
  compareWithSeats,
  computeUsageCost,
  computeUtilizationPct,
  forecastMonthEnd,
  getBillingMonthBounds,
  getDefaultModelPricing,
  getMonthFraction,
  isEvalClientSurface,
  microUsdToUsd,
  resolveModelAlias,
  type AllocationHealth,
  type BillingPeriodClosure,
  type BillingPeriodClosureSnapshot,
  type BillingPeriodClosureStatus,
  type BudgetPolicy,
  type CommitmentPool,
  type CommitmentPoolStatus,
  type DisplayCurrency,
  type ModelCatalogEntry,
  type ModelProvider,
  type OpsSettings,
  type PeriodChargebackCostCenterRow,
  type ScopeType,
  type StatisticalForecast,
  type TelemetrySourceHealth,
  type UsageTimeRange,
  type User,
  type UserRole,
} from '@agy/shared';
import type { UsageAnalyticsBucketRow } from '../db/repository.js';
import {
  getLocalMidnightIsoInTz,
  getMonthKey,
  getPeriodKeys,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import {
  ANALYTICS_RESPONSE_CACHE_MAX_ENTRIES,
  ANALYTICS_RESPONSE_CACHE_TTL_MS,
  DEFAULT_DATA_UNAVAILABLE_REASON,
  buildAnalyticsViewerKey,
  bumpFinopsCacheEpoch,
  createScopedResponseCache,
  fetchUnifiedTelemetry,
  getFinopsCacheEpoch,
  resolveUsageWindow,
  selectClosedSnapshotRowsForScope,
  type UnifiedTelemetryResult,
} from '../services/telemetryAggregator.js';
import {
  buildHierarchyTree,
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  syncTeamToLiteLlm,
  syncUserKeyLimitsToLiteLlm,
  type AppServices,
} from './context.js';

const RATE_CARD_READ_ROLES: readonly UserRole[] = ['org_admin', 'bu_admin', 'finops_viewer'];
const COMMITMENT_READ_ROLES: readonly UserRole[] = ['org_admin', 'finops_viewer'];
const PERIOD_LOCK_READ_ROLES: readonly UserRole[] = [
  'org_admin',
  'bu_admin',
  'finops_viewer',
  'security_auditor',
];
const ORG_ADMIN_ONLY: readonly UserRole[] = ['org_admin'];
const MAX_REBALANCE_USER_MONTHLY_LIMIT_USD = 500_000;
const MAX_REBALANCE_SCOPE_MONTHLY_LIMIT_USD = 10_000_000;

const OptionalQueryDateYmdSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD'),
  ])
  .transform((val) => (val === '' || val === null ? undefined : val))
  .optional();

const OptionalBillingMonthSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Must be YYYY-MM'),
  ])
  .transform((val) => (val === '' || val === null ? undefined : val))
  .optional();

const RateCardsQuerySchema = z.object({
  modelId: z.string().trim().max(128).optional(),
});

const CommitmentsQuerySchema = z.object({
  status: z.enum(['active', 'expired']).optional(),
  provider: z.string().trim().max(64).optional(),
});

const PeriodLockPostInputSchema = z.object({
  billingMonth: z
    .string()
    .trim()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'billingMonth must be YYYY-MM'),
  status: z.enum(['open', 'locked']).default('locked'),
  frozenCurrency: DisplayCurrencySchema.optional(),
  displayCurrency: DisplayCurrencySchema.optional(),
  frozenFxRate: z.number().positive().max(100_000).optional(),
  exchangeRateToUsd: z.number().positive().max(100_000).optional(),
  totalSpendUsd: z.number().min(0).max(1_000_000_000).optional(),
  totalBudgetUsd: z.number().min(0).max(1_000_000_000).optional(),
  disputeNotes: z
    .union([z.literal(''), z.null(), z.string().trim().max(4000)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
});

const RebalanceBudgetInputSchema = z.object({
  fromScopeType: ScopeTypeSchema,
  fromScopeId: z.string().trim().min(1).max(128),
  toScopeType: ScopeTypeSchema,
  toScopeId: z.string().trim().min(1).max(128),
  amountUsd: z.number().positive().max(10_000_000),
  dryRun: z.boolean().optional().default(false),
  reason: z.string().trim().min(3).max(500),
});

const ExecutiveReportQuerySchema = z.object({
  format: z.enum(['html', 'json']).default('json'),
  range: UsageTimeRangeSchema.default('mtd'),
  month: OptionalBillingMonthSchema,
  from: OptionalQueryDateYmdSchema,
  to: OptionalQueryDateYmdSchema,
  scopeType: z.enum(['org', 'bu', 'team']).optional(),
  scopeId: z.string().trim().min(1).max(128).optional(),
});

const CURRENCY_SYMBOLS: Record<DisplayCurrency, string> = {
  USD: '$',
  THB: '฿',
  SGD: 'S$',
  IDR: 'Rp',
  JPY: '¥',
  AUD: 'A$',
};

const ZERO_DECIMAL_CURRENCIES = new Set<DisplayCurrency>(['JPY', 'IDR']);

function formatReportMoney(
  usd: number,
  currency: DisplayCurrency | undefined,
  exchangeRateToUsd: number | undefined,
  decimals = 2,
): string {
  const safeCur: DisplayCurrency =
    currency && currency in CURRENCY_SYMBOLS ? currency : 'USD';
  const safeRate =
    safeCur !== 'USD' &&
    typeof exchangeRateToUsd === 'number' &&
    Number.isFinite(exchangeRateToUsd) &&
    exchangeRateToUsd > 0
      ? exchangeRateToUsd
      : 1;
  const converted = (Number.isFinite(usd) ? usd : 0) * safeRate;
  const sym = CURRENCY_SYMBOLS[safeCur];
  const resolvedDecimals = ZERO_DECIMAL_CURRENCIES.has(safeCur) ? 0 : decimals;
  const formatted = Math.abs(converted).toLocaleString('en-US', {
    minimumFractionDigits: resolvedDecimals,
    maximumFractionDigits: resolvedDecimals,
  });
  return converted < 0 ? `-${sym}${formatted}` : `${sym}${formatted}`;
}

function escapeHtml(raw: unknown): string {
  const str = raw === null || raw === undefined ? '' : String(raw);
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function enforceRoles(
  req: FastifyRequest,
  reply: FastifyReply,
  allowedRoles: readonly UserRole[],
): { allowed: true; authUser?: User } | { allowed: false } {
  const authUser = getAuthenticatedUser(req);
  if (authUser && !allowedRoles.includes(authUser.role)) {
    reply.code(403).send({
      error: `Insufficient role '${authUser.role}' for ${req.method.toUpperCase()} ${(req.url || '').split('?')[0]}`,
      code: 'FORBIDDEN_ROLE',
    });
    return { allowed: false };
  }
  return { allowed: true, authUser };
}

function isInternalProbeBucket(
  bucket: Pick<UsageAnalyticsBucketRow, 'servedModel' | 'requestedModel' | 'clientSurface'>,
): boolean {
  const served = (bucket.servedModel || '').trim().toLowerCase();
  const requested = (bucket.requestedModel || '').trim().toLowerCase();
  return (
    served.startsWith('__agy_probe_') ||
    requested.startsWith('__agy_probe_') ||
    isEvalClientSurface(bucket.clientSurface)
  );
}

function normalizeProviderForCommitment(raw: string): string {
  const s = raw.trim().toLowerCase();
  if (
    s === 'google' ||
    s === 'gcp' ||
    s === 'google cloud' ||
    s === 'google_cloud' ||
    s === 'vertex' ||
    s === 'vertex_ai' ||
    s === 'vertex ai'
  ) {
    return 'google';
  }
  if (s === 'azure' || s === 'azure_openai' || s === 'azure openai') {
    return 'azure_openai';
  }
  return s;
}

function inferModelProvider(
  modelId: string,
  catalogById: Map<string, ModelCatalogEntry>,
): ModelProvider {
  const resolved = resolveModelAlias(modelId);
  const fromCatalog = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
  if (fromCatalog) return fromCatalog.provider;
  const lower = resolved.toLowerCase();
  if (lower.includes('claude')) return 'anthropic';
  if (lower.includes('azure')) return 'azure_openai';
  if (lower.includes('gpt') || lower.includes('o1') || lower.includes('o3')) return 'openai';
  if (lower.includes('grok')) return 'xai';
  return 'google';
}

export interface EnrichedCommitmentPool extends CommitmentPool {
  realizedSpendUsd: number;
  utilizationPct: number;
  burnRatioPct: number;
  idleWasteUsd: number;
  overageUsd: number;
  estimatedDiscountSavingsUsd: number;
  matchedModelIds: string[];
}

export interface CommitmentsUtilizationResult {
  billingMonth: string;
  commitments: EnrichedCommitmentPool[];
  summary: {
    activePoolsCount: number;
    totalMonthlyCommitmentUsd: number;
    totalRealizedSpendUsd: number;
    totalIdleWasteUsd: number;
    totalEstimatedDiscountSavingsUsd: number;
    overallUtilizationPct: number;
  };
  degraded: boolean;
  dataUnavailable: boolean;
  dataUnavailableReason: string | null;
  sourceHealth: TelemetrySourceHealth[];
}

class RebalanceInsufficientHeadroomError extends Error {
  public readonly availableHeadroomUsd: number;
  public readonly fromMonthlyUsdLimit: number;
  public readonly fromSpendUsd: number;
  constructor(params: {
    message: string;
    availableHeadroomUsd: number;
    fromMonthlyUsdLimit: number;
    fromSpendUsd: number;
  }) {
    super(params.message);
    this.name = 'RebalanceInsufficientHeadroomError';
    this.availableHeadroomUsd = params.availableHeadroomUsd;
    this.fromMonthlyUsdLimit = params.fromMonthlyUsdLimit;
    this.fromSpendUsd = params.fromSpendUsd;
  }
}

class RebalancePreconditionError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'RebalancePreconditionError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function emptyCommitmentsUtilizationResult(billingMonth: string): CommitmentsUtilizationResult {
  return {
    billingMonth,
    commitments: [],
    summary: {
      activePoolsCount: 0,
      totalMonthlyCommitmentUsd: 0,
      totalRealizedSpendUsd: 0,
      totalIdleWasteUsd: 0,
      totalEstimatedDiscountSavingsUsd: 0,
      overallUtilizationPct: 0,
    },
    degraded: false,
    dataUnavailable: false,
    dataUnavailableReason: null,
    sourceHealth: [],
  };
}

function poolMatchesBucket(
  pool: CommitmentPool,
  bucket: { usageDate: string; modelId: string; provider: ModelProvider; displayName: string },
): boolean {
  const fromDate = String(pool.effectiveFrom ?? '').slice(0, 10);
  if (fromDate && bucket.usageDate < fromDate) return false;
  const toDate = pool.effectiveTo ? String(pool.effectiveTo).slice(0, 10) : '';
  if (toDate && bucket.usageDate > toDate) return false;

  const normPoolProvider = normalizeProviderForCommitment(pool.provider);
  const normModelProvider = normalizeProviderForCommitment(bucket.provider);
  if (normPoolProvider !== 'all' && normPoolProvider !== normModelProvider) {
    return false;
  }
  const familyLower = pool.modelFamily?.trim().toLowerCase() ?? '';
  if (familyLower) {
    if (
      !bucket.modelId.toLowerCase().includes(familyLower) &&
      !bucket.displayName.toLowerCase().includes(familyLower)
    ) {
      return false;
    }
  }
  return true;
}

function compareCommitmentPoolPriority(a: CommitmentPool, b: CommitmentPool): number {
  const aHasFamily = Boolean(a.modelFamily?.trim());
  const bHasFamily = Boolean(b.modelFamily?.trim());
  if (aHasFamily !== bHasFamily) return aHasFamily ? -1 : 1;

  const aSpecificProvider = normalizeProviderForCommitment(a.provider) !== 'all';
  const bSpecificProvider = normalizeProviderForCommitment(b.provider) !== 'all';
  if (aSpecificProvider !== bSpecificProvider) return aSpecificProvider ? -1 : 1;

  const discDiff = (b.discountPct ?? 0) - (a.discountPct ?? 0);
  if (Math.abs(discDiff) > 1e-9) return discDiff;

  return a.commitmentId.localeCompare(b.commitmentId);
}

async function computeCommitmentsUtilization(
  services: AppServices,
  opsSettings: OpsSettings,
  filter?: { status?: CommitmentPoolStatus; provider?: string },
  now: Date = new Date(),
  preloaded?: {
    catalog: ModelCatalogEntry[];
    primaryOrgId: string;
    allUsers: User[];
    unified: UnifiedTelemetryResult;
  },
): Promise<CommitmentsUtilizationResult> {
  const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
  const billingCycleStartDay = normalizeBillingCycleStartDay(
    opsSettings.billingCycleStartDay ?? 1,
  );
  const monthKey = getMonthKey(now, timeZone, billingCycleStartDay);
  const { monthStartIso } = getPeriodKeys(now, timeZone, billingCycleStartDay);
  const { startDate: monthStartDate, nextStartDate } = getBillingMonthBounds(
    monthKey,
    billingCycleStartDay,
  );
  const monthEndDate = addDaysToDateKey(nextStartDate, -1);
  const nextMonthStartIso = getLocalMidnightIsoInTz(nextStartDate, timeZone);

  const [allPools, catalog, primaryOrgId, allUsers] = preloaded
    ? [
        await services.repo.listCommitmentPools(filter),
        preloaded.catalog,
        preloaded.primaryOrgId,
        preloaded.allUsers,
      ]
    : await Promise.all([
        services.repo.listCommitmentPools(filter),
        services.repo.listModels(),
        services.repo.listOrganizations().then((orgs) => orgs[0]?.orgId ?? ''),
        services.repo.listUsers(),
      ]);

  const dayKeys: string[] = [];
  for (let d = monthStartDate; d <= monthEndDate; d = addDaysToDateKey(d, 1)) {
    dayKeys.push(d);
  }

  // Fetch unified telemetry (Gateway SQL/BQ + Direct Vertex PAYG) for the exact billing month
  const unified =
    preloaded?.unified ??
    (await fetchUnifiedTelemetry({
      services,
      opsSettings,
      users: allUsers,
      catalog,
      primaryOrgId,
      source: 'all',
      windowKeys: dayKeys,
      fetchSinceIso: monthStartIso,
      fetchUntilIso: nextMonthStartIso,
      includeHeatmap: false,
      includeHourly: false,
      hourlySinceIso: monthStartIso,
      hourlyUntilIso: nextMonthStartIso,
      filter: primaryOrgId ? { orgId: primaryOrgId } : {},
      providerFilter: 'all',
      allowOrgWideLitellm: false,
      now,
    }));

  const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));

  // Aggregate non-probe spend by (usageDate, canonicalModelId) across Gateway + Direct Vertex
  const datedModelSpend = new Map<
    string,
    { usageDate: string; modelId: string; provider: ModelProvider; displayName: string; usd: number }
  >();
  for (const b of unified.activeBuckets) {
    if (isInternalProbeBucket(b)) continue;
    if (b.usageDate < monthStartDate || b.usageDate > monthEndDate) continue;
    const cost = computeUsageCost(b, catalogById);
    if (cost.totalUsd <= 0) continue;
    const key = `${b.usageDate}|${cost.resolvedModel}`;
    const existing = datedModelSpend.get(key);
    if (existing) {
      existing.usd += cost.totalUsd;
    } else {
      datedModelSpend.set(key, {
        usageDate: b.usageDate,
        modelId: cost.resolvedModel,
        provider: inferModelProvider(cost.resolvedModel, catalogById),
        displayName: catalogById.get(cost.resolvedModel)?.displayName ?? cost.resolvedModel,
        usd: cost.totalUsd,
      });
    }
  }

  // Attribute each (usageDate, modelId) bucket to AT MOST ONE winning active pool
  // (most specific modelFamily -> specific provider -> highest discount -> commitmentId),
  // eliminating double-counting across overlapping active commitment pools.
  const activePoolList = allPools
    .filter((p) => p.status === 'active')
    .sort(compareCommitmentPoolPriority);
  const inactivePoolList = allPools
    .filter((p) => p.status !== 'active')
    .sort(compareCommitmentPoolPriority);

  const realizedByPoolId = new Map<string, number>();
  const matchedModelsByPoolId = new Map<string, Set<string>>();
  for (const pool of allPools) {
    realizedByPoolId.set(pool.commitmentId, 0);
    matchedModelsByPoolId.set(pool.commitmentId, new Set<string>());
  }

  for (const bucket of datedModelSpend.values()) {
    const winningActive = activePoolList.find((pool) => poolMatchesBucket(pool, bucket));
    if (winningActive) {
      realizedByPoolId.set(
        winningActive.commitmentId,
        (realizedByPoolId.get(winningActive.commitmentId) ?? 0) + bucket.usd,
      );
      matchedModelsByPoolId.get(winningActive.commitmentId)!.add(bucket.modelId);
      continue;
    }
    const winningInactive = inactivePoolList.find((pool) => poolMatchesBucket(pool, bucket));
    if (winningInactive) {
      realizedByPoolId.set(
        winningInactive.commitmentId,
        (realizedByPoolId.get(winningInactive.commitmentId) ?? 0) + bucket.usd,
      );
      matchedModelsByPoolId.get(winningInactive.commitmentId)!.add(bucket.modelId);
    }
  }

  const enriched: EnrichedCommitmentPool[] = allPools.map((pool) => {
    const realizedSpendUsd = realizedByPoolId.get(pool.commitmentId) ?? 0;
    const matchedModelIds = Array.from(matchedModelsByPoolId.get(pool.commitmentId) ?? []).sort();

    const commitUsd = Math.max(0, pool.monthlyCommitmentUsd);
    const realizedRounded = Number(realizedSpendUsd.toFixed(4));
    const burnRatioPct =
      commitUsd > 0 ? Number(((realizedSpendUsd / commitUsd) * 100).toFixed(1)) : 0;
    const utilizationPct =
      commitUsd > 0 ? Number(Math.min(100, (realizedSpendUsd / commitUsd) * 100).toFixed(1)) : 0;
    const idleWasteUsd = Number(Math.max(0, commitUsd - realizedSpendUsd).toFixed(2));
    const overageUsd = Number(Math.max(0, realizedSpendUsd - commitUsd).toFixed(2));
    const coveredUsd = Math.min(realizedSpendUsd, commitUsd);
    const estimatedDiscountSavingsUsd = Number(
      (coveredUsd * (Math.max(0, Math.min(100, pool.discountPct ?? 0)) / 100)).toFixed(2),
    );

    return {
      ...pool,
      realizedSpendUsd: realizedRounded,
      utilizationPct,
      burnRatioPct,
      idleWasteUsd,
      overageUsd,
      estimatedDiscountSavingsUsd,
      matchedModelIds,
    };
  });

  // Only count active pools whose effective date range overlaps the current billing month
  const activePools = enriched.filter((p) => {
    if (p.status !== 'active') return false;
    const fromDate = String(p.effectiveFrom ?? '').slice(0, 10);
    const toDate = p.effectiveTo ? String(p.effectiveTo).slice(0, 10) : '';
    if (fromDate && fromDate > monthEndDate) return false;
    if (toDate && toDate < monthStartDate) return false;
    return true;
  });
  const totalMonthlyCommitmentUsd = Number(
    activePools.reduce((sum, p) => sum + Math.max(0, p.monthlyCommitmentUsd), 0).toFixed(2),
  );
  const totalRealizedSpendUsd = Number(
    activePools.reduce((sum, p) => sum + p.realizedSpendUsd, 0).toFixed(2),
  );
  const totalIdleWasteUsd = Number(
    activePools.reduce((sum, p) => sum + p.idleWasteUsd, 0).toFixed(2),
  );
  const totalEstimatedDiscountSavingsUsd = Number(
    activePools.reduce((sum, p) => sum + p.estimatedDiscountSavingsUsd, 0).toFixed(2),
  );
  const overallUtilizationPct =
    totalMonthlyCommitmentUsd > 0
      ? Number(
          Math.min(100, (totalRealizedSpendUsd / totalMonthlyCommitmentUsd) * 100).toFixed(1),
        )
      : 0;

  return {
    billingMonth: monthKey,
    commitments: enriched,
    summary: {
      activePoolsCount: activePools.length,
      totalMonthlyCommitmentUsd,
      totalRealizedSpendUsd,
      totalIdleWasteUsd,
      totalEstimatedDiscountSavingsUsd,
      overallUtilizationPct,
    },
    degraded: unified.degraded,
    dataUnavailable: unified.dataUnavailable,
    dataUnavailableReason: unified.dataUnavailableReason,
    sourceHealth: unified.sourceHealth,
  };
}

interface PeriodChargebackSnapshot {
  billingMonth: string;
  periodStart: string;
  periodEnd: string;
  totalSpendUsd: number;
  totalBudgetUsd: number;
  totalAllocatedBudgetUsd: number;
  totalTopUpsGrantedUsd: number;
  unattributedSpendUsd: number;
  costCenters: PeriodChargebackCostCenterRow[];
  degraded: boolean;
  dataUnavailable: boolean;
  dataUnavailableReason: string | null;
}

function computeDeterministicChargebackSha256(params: {
  billingMonth: string;
  frozenCurrency: DisplayCurrency;
  frozenFxRate: number;
  totalSpendUsd: number;
  totalBudgetUsd: number;
  costCenters: readonly PeriodChargebackCostCenterRow[];
}): string {
  const canonical = JSON.stringify({
    billingMonth: params.billingMonth,
    frozenCurrency: params.frozenCurrency,
    frozenFxRate: Number(params.frozenFxRate.toFixed(6)),
    totalSpendUsd: Number(params.totalSpendUsd.toFixed(4)),
    totalBudgetUsd: Number(params.totalBudgetUsd.toFixed(4)),
    costCenters: [...params.costCenters]
      .sort((a, b) => a.costCenter.localeCompare(b.costCenter))
      .map((cc) => ({
        costCenter: cc.costCenter,
        buIds: [...cc.buIds].sort(),
        allocatedBudgetUsd: Number(cc.allocatedBudgetUsd.toFixed(2)),
        effectiveBudgetUsd: Number(cc.effectiveBudgetUsd.toFixed(2)),
        actualSpendUsd: Number(cc.actualSpendUsd.toFixed(4)),
      })),
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

async function computePeriodChargebackSnapshot(
  services: AppServices,
  billingMonth: string,
  opsSettings: OpsSettings,
  scopeFilter?: { buId?: string },
  preloaded?: {
    tree: Awaited<ReturnType<typeof buildHierarchyTree>>;
    catalog: ModelCatalogEntry[];
    allUsers: User[];
    unified?: UnifiedTelemetryResult;
  },
): Promise<PeriodChargebackSnapshot> {
  const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
  const { startDate: periodStart, nextStartDate } = getBillingMonthBounds(
    billingMonth,
    normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay),
  );
  const periodEnd = addDaysToDateKey(nextStartDate, -1);
  const sinceIso = getLocalMidnightIsoInTz(periodStart, timeZone);
  const untilIso = getLocalMidnightIsoInTz(nextStartDate, timeZone);
  const windowKeys: string[] = [];
  for (let d = periodStart; d <= periodEnd; d = addDaysToDateKey(d, 1)) {
    windowKeys.push(d);
  }

  const [tree, catalog, allUsers, deletedBuLabels] = await Promise.all([
    preloaded ? Promise.resolve(preloaded.tree) : buildHierarchyTree(services, { includeUsers: false }),
    preloaded ? Promise.resolve(preloaded.catalog) : services.repo.listModels(),
    preloaded
      ? Promise.resolve(
          scopeFilter?.buId
            ? preloaded.allUsers.filter((u) => u.buId === scopeFilter.buId)
            : preloaded.allUsers,
        )
      : services.repo.listUsers(scopeFilter?.buId ? { buId: scopeFilter.buId } : undefined),
    services.repo.listDeletedBuLabels(),
  ]);

  const primaryOrg = tree.organizations[0];
  const unified =
    preloaded?.unified ??
    (await fetchUnifiedTelemetry({
      services,
      opsSettings,
      users: allUsers,
      catalog,
      primaryOrgId: primaryOrg?.orgId ?? '',
      source: 'all',
      windowKeys,
      fetchSinceIso: sinceIso,
      fetchUntilIso: untilIso,
      includeHeatmap: false,
      includeHourly: false,
      hourlySinceIso: sinceIso,
      hourlyUntilIso: untilIso,
      filter: scopeFilter?.buId
        ? { buId: scopeFilter.buId }
        : primaryOrg?.orgId
          ? { orgId: primaryOrg.orgId }
          : {},
      providerFilter: 'all',
      allowOrgWideLitellm: false,
      now: new Date(),
    }));
  const rawBuckets = unified.activeBuckets;

  const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));
  const visibleBus = (primaryOrg?.businessUnits ?? []).filter((b) =>
    scopeFilter?.buId ? b.buId === scopeFilter.buId : true,
  );
  const buById = new Map(visibleBus.map((b) => [b.buId, b]));
  const deletedBuById = new Map(deletedBuLabels.map((d) => [d.buId, d]));

  const provByBu = new Map<string, Set<string>>();
  for (const u of allUsers) {
    if (u.status !== 'active') continue;
    let set = provByBu.get(u.buId);
    if (!set) {
      set = new Set();
      provByBu.set(u.buId, set);
    }
    set.add(u.userId);
  }

  const buSpendMap = new Map<
    string,
    { usd: number; cacheSaved: number; dgSaved: number; activeUsers: Set<string> }
  >();
  let unattributedSpendUsd = 0;

  for (const b of rawBuckets) {
    if (b.usageDate < periodStart || b.usageDate > periodEnd) continue;
    if (isInternalProbeBucket(b)) continue;
    if (scopeFilter?.buId && b.buId !== scopeFilter.buId) continue;
    const calc = computeUsageCost(b, catalogById);
    if (buById.has(b.buId) || (!scopeFilter?.buId && deletedBuById.has(b.buId))) {
      const cur = buSpendMap.get(b.buId) ?? {
        usd: 0,
        cacheSaved: 0,
        dgSaved: 0,
        activeUsers: new Set<string>(),
      };
      cur.usd += calc.totalUsd;
      cur.cacheSaved += calc.cacheSavingsUsd;
      cur.dgSaved += calc.downgradeSavingsUsd;
      if (b.userId) cur.activeUsers.add(b.userId);
      buSpendMap.set(b.buId, cur);
    } else if (!scopeFilter?.buId) {
      unattributedSpendUsd += calc.totalUsd;
    }
  }

  const ccAcc = new Map<
    string,
    {
      buIds: string[];
      buNames: string[];
      provisionedUsers: number;
      activeUsers: number;
      allocatedBudgetUsd: number;
      topUpsGrantedUsd: number;
      effectiveBudgetUsd: number;
      actualSpendUsd: number;
      cacheSavingsUsd: number;
      downgradeSavingsUsd: number;
      hasUncapped: boolean;
    }
  >();

  for (const bu of visibleBus) {
    const cc = (bu.costCenter ?? '').trim() || 'UNASSIGNED';
    const provSet = provByBu.get(bu.buId) ?? new Set<string>();
    const sp = buSpendMap.get(bu.buId);
    let actCount = 0;
    if (sp) {
      for (const uid of sp.activeUsers) {
        if (provSet.has(uid)) actCount += 1;
      }
    }
    const cur = ccAcc.get(cc) ?? {
      buIds: [],
      buNames: [],
      provisionedUsers: 0,
      activeUsers: 0,
      allocatedBudgetUsd: 0,
      topUpsGrantedUsd: 0,
      effectiveBudgetUsd: 0,
      actualSpendUsd: 0,
      cacheSavingsUsd: 0,
      downgradeSavingsUsd: 0,
      hasUncapped: false,
    };
    cur.buIds.push(bu.buId);
    cur.buNames.push(bu.name);
    cur.provisionedUsers += provSet.size;
    cur.activeUsers += actCount;
    cur.allocatedBudgetUsd += bu.baseLimitUsd;
    cur.topUpsGrantedUsd += bu.activeTopupUsd;
    cur.effectiveBudgetUsd += bu.effectiveLimitUsd;
    cur.actualSpendUsd += sp?.usd ?? 0;
    cur.cacheSavingsUsd += sp?.cacheSaved ?? 0;
    cur.downgradeSavingsUsd += sp?.dgSaved ?? 0;
    if (bu.policy.monthlyUncapped) cur.hasUncapped = true;
    ccAcc.set(cc, cur);
  }

  if (!scopeFilter?.buId) {
    for (const [buId, sp] of buSpendMap.entries()) {
      if (buById.has(buId)) continue;
      const archived = deletedBuById.get(buId);
      if (!archived || sp.usd <= 0) continue;
      const cc = (archived.costCenter ?? '').trim() || 'UNASSIGNED';
      const cur = ccAcc.get(cc) ?? {
        buIds: [],
        buNames: [],
        provisionedUsers: 0,
        activeUsers: 0,
        allocatedBudgetUsd: 0,
        topUpsGrantedUsd: 0,
        effectiveBudgetUsd: 0,
        actualSpendUsd: 0,
        cacheSavingsUsd: 0,
        downgradeSavingsUsd: 0,
        hasUncapped: false,
      };
      cur.buIds.push(archived.buId);
      cur.buNames.push(`${archived.name} (Archived)`);
      cur.activeUsers += sp.activeUsers.size;
      cur.actualSpendUsd += sp.usd;
      cur.cacheSavingsUsd += sp.cacheSaved;
      cur.downgradeSavingsUsd += sp.dgSaved;
      ccAcc.set(cc, cur);
    }
  }

  let totalSpendUsd = unattributedSpendUsd;
  let totalBudgetUsd = 0;
  let totalAllocatedBudgetUsd = 0;
  let totalTopUpsGrantedUsd = 0;

  const costCenters: PeriodChargebackCostCenterRow[] = Array.from(ccAcc.entries())
    .map(([costCenter, g]) => {
      totalSpendUsd += g.actualSpendUsd;
      totalBudgetUsd += g.effectiveBudgetUsd;
      totalAllocatedBudgetUsd += g.allocatedBudgetUsd;
      totalTopUpsGrantedUsd += g.topUpsGrantedUsd;
      const util =
        !g.hasUncapped && g.effectiveBudgetUsd > 0
          ? computeUtilizationPct(g.actualSpendUsd, g.effectiveBudgetUsd)
          : null;
      const varianceUsd = Number((g.actualSpendUsd - g.effectiveBudgetUsd).toFixed(2));
      const variancePct =
        g.effectiveBudgetUsd > 0
          ? Number(((varianceUsd / g.effectiveBudgetUsd) * 100).toFixed(1))
          : null;
      let allocationHealth: AllocationHealth = 'balanced';
      if (util !== null && util >= 90) allocationHealth = 'constrained';
      else if (util !== null && util < 25 && g.effectiveBudgetUsd >= 50) {
        allocationHealth = 'under_utilized';
      }
      const { savingsUsd: paygVsSeatsSavingsUsd } = compareWithSeats({
        seatPriceConfirmed: opsSettings.seatPriceConfirmed,
        seatPriceUsd: opsSettings.seatBenchmarkUsdPerUser,
        activePeople: g.activeUsers,
        monthFraction: 1,
        spendUsd: g.actualSpendUsd,
      });
      return {
        costCenter,
        buIds: [...g.buIds].sort(),
        buNames: g.buNames,
        allocatedBudgetUsd: Number(g.allocatedBudgetUsd.toFixed(2)),
        topUpsGrantedUsd: Number(g.topUpsGrantedUsd.toFixed(2)),
        effectiveBudgetUsd: Number(g.effectiveBudgetUsd.toFixed(2)),
        actualSpendUsd: Number(g.actualSpendUsd.toFixed(4)),
        varianceUsd,
        variancePct,
        utilizationPct: util,
        allocationHealth,
        provisionedUsers: g.provisionedUsers,
        activeUsers: g.activeUsers,
        paygVsSeatsSavingsUsd,
        cacheSavingsUsd: Number(g.cacheSavingsUsd.toFixed(2)),
        downgradeSavingsUsd: Number(g.downgradeSavingsUsd.toFixed(2)),
      };
    })
    .sort((a, b) => a.costCenter.localeCompare(b.costCenter));

  return {
    billingMonth,
    periodStart,
    periodEnd,
    totalSpendUsd: Number(totalSpendUsd.toFixed(4)),
    totalBudgetUsd: Number(totalBudgetUsd.toFixed(2)),
    totalAllocatedBudgetUsd: Number(totalAllocatedBudgetUsd.toFixed(2)),
    totalTopUpsGrantedUsd: Number(totalTopUpsGrantedUsd.toFixed(2)),
    unattributedSpendUsd: Number(unattributedSpendUsd.toFixed(4)),
    costCenters,
    degraded: unified.degraded,
    dataUnavailable: unified.dataUnavailable,
    dataUnavailableReason: unified.dataUnavailableReason,
  };
}

async function resolveScopeDisplayName(
  services: AppServices,
  scopeType: ScopeType,
  scopeId: string,
): Promise<{ exists: boolean; name: string; buId?: string | null }> {
  if (scopeType === 'org') {
    const org = await services.repo.getOrganization(scopeId);
    return org ? { exists: true, name: org.name, buId: null } : { exists: false, name: scopeId };
  }
  if (scopeType === 'bu') {
    const bu = await services.repo.getBusinessUnit(scopeId);
    return bu ? { exists: true, name: bu.name, buId: bu.buId } : { exists: false, name: scopeId };
  }
  if (scopeType === 'team') {
    const team = await services.repo.getTeam(scopeId);
    return team
      ? { exists: true, name: team.name, buId: team.buId }
      : { exists: false, name: scopeId };
  }
  const user = await services.repo.getUser(scopeId);
  return user
    ? { exists: true, name: `${user.displayName} (${user.email})`, buId: user.buId }
    : { exists: false, name: scopeId };
}

function buildPreservedPolicyPatch(
  policy: BudgetPolicy,
  nextMonthlyUsdLimit: number,
  updatedBy: string,
) {
  return {
    monthlyUsdLimit: nextMonthlyUsdLimit,
    monthlyUncapped: false,
    dailyUsdLimit: policy.dailyUsdLimit,
    alertPct1: policy.alertPct1,
    alertPct2: policy.alertPct2,
    downgradePct: policy.downgradePct,
    hardStopPct: policy.hardStopPct,
    downgradeMap: { ...policy.downgradeMap },
    resetTimezone: policy.resetTimezone,
    tpmLimit: policy.tpmLimit ?? null,
    rpmLimit: policy.rpmLimit ?? null,
    maxParallelRequests: policy.maxParallelRequests ?? null,
    allowedModelIds: policy.allowedModelIds ?? null,
    allowedMcpServers: policy.allowedMcpServers ?? null,
    blockedMcpServers: policy.blockedMcpServers ?? null,
    blockedTools: policy.blockedTools ?? null,
    maxToolSchemaEstTokens: policy.maxToolSchemaEstTokens ?? null,
    maxInputTokensPerRequest: policy.maxInputTokensPerRequest ?? null,
    maxCostUsdPerRequest: policy.maxCostUsdPerRequest ?? null,
    enforcementMode: policy.enforcementMode ?? 'enforce',
    updatedBy,
  };
}

interface ExecutiveReportPayload {
  generatedAt: string;
  period: {
    range: UsageTimeRange;
    from: string;
    to: string;
    billingMonth: string;
    timezone: string;
    displayCurrency: DisplayCurrency;
    exchangeRateToUsd: number;
  };
  scope: {
    scopeType: 'org' | 'bu' | 'team';
    scopeId: string;
    scopeName: string;
    clamped?: boolean;
  };
  kpis: {
    totalSpendUsd: number;
    effectiveBudgetUsd: number | null;
    utilizationPct: number | null;
    totalRequests: number;
    totalTokens: number;
    activeUsersCount: number;
    provisionedUsersCount: number;
    adoptionRatePct: number;
    cacheHitRatePct: number;
    cacheSavingsUsd: number;
    downgradeSavingsUsd: number;
    totalOptimizationSavingsUsd: number;
    paygVsSeatsSavingsUsd: number | null;
    projectedEomUsd: number;
    statisticalForecast: StatisticalForecast;
  };
  bva: {
    summary: {
      totalAllocatedBudgetUsd: number;
      totalEffectiveBudgetUsd: number;
      totalActualSpendUsd: number;
      netVarianceUsd: number;
    };
    rows: PeriodChargebackCostCenterRow[];
  };
  commitments: {
    summary: CommitmentsUtilizationResult['summary'];
    items: EnrichedCommitmentPool[];
  };
  topModels: Array<{
    modelId: string;
    displayName: string;
    provider: ModelProvider;
    requestCount: number;
    totalTokens: number;
    totalUsd: number;
    sharePct: number;
    cacheHitRatePct: number;
  }>;
  periodLock: {
    billingMonth: string;
    status: BillingPeriodClosureStatus;
    exportSha256: string;
    checksumSource: 'period_lock' | 'live_preview';
    frozenCurrency: DisplayCurrency;
    frozenFxRate: number;
    lockedBy: string | null;
    lockedAt: string | null;
    disputeNotes: string | null;
  };
  lockedDisplayCurrency: DisplayCurrency | null;
  lockedExchangeRate: number | null;
  snapshotUsed: boolean;
  isClosedSnapshot: boolean;
  budgetsReflectCurrentConfig: boolean;
  degraded: boolean;
  dataUnavailable: boolean;
  dataUnavailableReason: string | null;
  sourceHealth: TelemetrySourceHealth[];
}

function renderExecutiveReportHtml(report: ExecutiveReportPayload): string {
  const cur = report.period.displayCurrency;
  const fx = report.period.exchangeRateToUsd;
  const fmt = (usd: number, dec = 2) => formatReportMoney(usd, cur, fx, dec);
  const fmtInt = (n: number) => Math.round(n).toLocaleString('en-US');

  const bvaRowsHtml =
    report.bva.rows.length > 0
      ? report.bva.rows
          .map(
            (r) => `
          <tr>
            <td><strong>${escapeHtml(r.costCenter)}</strong><div class="sub">${escapeHtml(r.buNames.join(', '))}</div></td>
            <td class="num">${escapeHtml(fmt(r.allocatedBudgetUsd, 0))}</td>
            <td class="num">${escapeHtml(fmt(r.effectiveBudgetUsd, 0))}</td>
            <td class="num">${escapeHtml(fmt(r.actualSpendUsd, 2))}</td>
            <td class="num ${r.varianceUsd > 0 ? 'warn' : 'ok'}">${escapeHtml(fmt(r.varianceUsd, 2))}</td>
            <td class="num">${r.utilizationPct !== null ? `${r.utilizationPct.toFixed(1)}%` : 'Uncapped'}</td>
          </tr>`,
          )
          .join('')
      : `<tr><td colspan="6" class="empty">No cost-center budget rows recorded for this scope.</td></tr>`;

  const commitmentRowsHtml =
    report.commitments.items.length > 0
      ? report.commitments.items
          .map(
            (c) => `
          <tr>
            <td><strong>${escapeHtml(c.name)}</strong><div class="sub">${escapeHtml(c.provider)}${c.modelFamily ? ` · ${escapeHtml(c.modelFamily)}` : ''} · ${escapeHtml(c.commitmentType)}</div></td>
            <td class="num">${escapeHtml(fmt(c.monthlyCommitmentUsd, 0))}</td>
            <td class="num">${escapeHtml(fmt(c.realizedSpendUsd, 2))}</td>
            <td class="num">${c.utilizationPct.toFixed(1)}%</td>
            <td class="num ${c.idleWasteUsd > 0 ? 'warn' : 'ok'}">${escapeHtml(fmt(c.idleWasteUsd, 2))}</td>
            <td class="num">${c.discountPct.toFixed(1)}%</td>
          </tr>`,
          )
          .join('')
      : `<tr><td colspan="6" class="empty">No active CUD / GSU commitment pools configured.</td></tr>`;

  const modelRowsHtml =
    report.topModels.length > 0
      ? report.topModels
          .map(
            (m) => `
          <tr>
            <td><strong>${escapeHtml(m.displayName)}</strong><div class="sub">${escapeHtml(m.modelId)} · ${escapeHtml(m.provider)}</div></td>
            <td class="num">${escapeHtml(fmtInt(m.requestCount))}</td>
            <td class="num">${escapeHtml(fmtInt(m.totalTokens))}</td>
            <td class="num">${escapeHtml(fmt(m.totalUsd, 2))}</td>
            <td class="num">${m.sharePct.toFixed(1)}%</td>
            <td class="num">${m.cacheHitRatePct.toFixed(1)}%</td>
          </tr>`,
          )
          .join('')
      : `<tr><td colspan="6" class="empty">No model usage recorded in the selected window.</td></tr>`;

  const fxCaption =
    cur !== 'USD' ? `Display currency: ${cur} (1 USD = ${fx} ${cur})` : 'Display currency: USD';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Executive FinOps Report — ${escapeHtml(report.scope.scopeName)} (${escapeHtml(report.period.from)} to ${escapeHtml(report.period.to)})</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px;
      background: #ffffff;
      color: #0f172a;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 13px;
      line-height: 1.5;
    }
    .page { max-width: 1020px; margin: 0 auto; }
    header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      border-bottom: 2px solid #1d4ed8;
      padding-bottom: 16px;
      margin-bottom: 24px;
    }
    h1 { margin: 0 0 4px 0; font-size: 22px; font-weight: 700; color: #0f172a; }
    h2 {
      margin: 28px 0 10px 0;
      font-size: 14px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #1e3a8a;
      border-bottom: 1px solid #e2e8f0;
      padding-bottom: 6px;
    }
    .meta { color: #475569; font-size: 12px; }
    .meta-right { text-align: right; color: #475569; font-size: 12px; }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 12px;
      margin-bottom: 20px;
    }
    .kpi-card {
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      padding: 12px 14px;
      background: #f8fafc;
    }
    .kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.03em; color: #64748b; }
    .kpi-value { font-size: 20px; font-weight: 700; color: #0f172a; margin-top: 4px; }
    .kpi-sub { font-size: 11px; color: #475569; margin-top: 2px; }
    table { width: 100%; border-collapse: collapse; margin-top: 6px; }
    th, td { padding: 8px 10px; border-bottom: 1px solid #e2e8f0; text-align: left; vertical-align: top; }
    th { background: #f8fafc; font-size: 11px; font-weight: 600; text-transform: uppercase; color: #475569; }
    td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
    .sub { font-size: 11px; color: #64748b; }
    .ok { color: #0f766e; }
    .warn { color: #b45309; }
    .empty { text-align: center; color: #64748b; padding: 16px; }
    .checksum-box {
      margin-top: 28px;
      padding: 14px 16px;
      border: 1px solid #cbd5e1;
      border-left: 4px solid #1d4ed8;
      border-radius: 6px;
      background: #f8fafc;
    }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 11px; word-break: break-all; }
    @media print {
      body { padding: 0; }
      .kpi-card, .checksum-box { break-inside: avoid; }
      table { page-break-inside: auto; }
      tr { break-inside: avoid; }
    }
  </style>
</head>
<body>
  <div class="page">
    <header>
      <div>
        <h1>Enterprise AI FinOps Executive Report</h1>
        <div class="meta">Scope: <strong>${escapeHtml(report.scope.scopeName)}</strong> (${escapeHtml(report.scope.scopeType.toUpperCase())}) · Window: ${escapeHtml(report.period.from)} to ${escapeHtml(report.period.to)} (${escapeHtml(report.period.range)})</div>
        <div class="meta">${escapeHtml(fxCaption)} · Timezone: ${escapeHtml(report.period.timezone)}</div>
      </div>
      <div class="meta-right">
        <div><strong>Billing Period:</strong> ${escapeHtml(report.periodLock.billingMonth)}</div>
        <div><strong>Lock Status:</strong> ${escapeHtml(report.periodLock.status.toUpperCase())}</div>
        <div><strong>Generated:</strong> ${escapeHtml(report.generatedAt)}</div>
      </div>
    </header>

    <section class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Realized Spend</div>
        <div class="kpi-value">${escapeHtml(fmt(report.kpis.totalSpendUsd, 2))}</div>
        <div class="kpi-sub">${report.kpis.effectiveBudgetUsd !== null ? `Budget: ${escapeHtml(fmt(report.kpis.effectiveBudgetUsd, 0))} (${report.kpis.utilizationPct?.toFixed(1) ?? '0.0'}%)` : 'Uncapped scope'}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Month-end forecast</div>
        <div class="kpi-value">${escapeHtml(fmt(report.kpis.projectedEomUsd, 0))}</div>
        <div class="kpi-sub">Likely ${escapeHtml(fmt(report.kpis.statisticalForecast.p10EomUsd, 0))} to ${escapeHtml(fmt(report.kpis.statisticalForecast.p90EomUsd, 0))}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Optimization Savings</div>
        <div class="kpi-value">${escapeHtml(fmt(report.kpis.totalOptimizationSavingsUsd, 2))}</div>
        <div class="kpi-sub">Cache ${escapeHtml(fmt(report.kpis.cacheSavingsUsd, 2))} (${report.kpis.cacheHitRatePct.toFixed(1)}% hit) · Downgrade ${escapeHtml(fmt(report.kpis.downgradeSavingsUsd, 2))}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Developer Adoption</div>
        <div class="kpi-value">${escapeHtml(fmtInt(report.kpis.activeUsersCount))} / ${escapeHtml(fmtInt(report.kpis.provisionedUsersCount))}</div>
        <div class="kpi-sub">${report.kpis.adoptionRatePct.toFixed(1)}% active · ${escapeHtml(fmtInt(report.kpis.totalRequests))} requests</div>
      </div>
    </section>

    <h2>Budget vs Actual (Cost-Center Chargeback)</h2>
    <table>
      <thead>
        <tr>
          <th>Cost Center / Business Units</th>
          <th class="num">Base Budget</th>
          <th class="num">Effective Budget</th>
          <th class="num">Actual Spend</th>
          <th class="num">Variance</th>
          <th class="num">Utilization</th>
        </tr>
      </thead>
      <tbody>
        ${bvaRowsHtml}
      </tbody>
    </table>

    <h2>CUD &amp; Provisioned Commitment Utilization</h2>
    <div class="meta">Active Pools: ${report.commitments.summary.activePoolsCount} · Total Commitment: ${escapeHtml(fmt(report.commitments.summary.totalMonthlyCommitmentUsd, 0))}/mo · Overall Utilization: ${report.commitments.summary.overallUtilizationPct.toFixed(1)}% · Idle Waste: ${escapeHtml(fmt(report.commitments.summary.totalIdleWasteUsd, 2))}</div>
    <table>
      <thead>
        <tr>
          <th>Commitment Pool</th>
          <th class="num">Monthly Commit</th>
          <th class="num">Realized Spend</th>
          <th class="num">Utilization</th>
          <th class="num">Idle CUD Waste</th>
          <th class="num">Discount</th>
        </tr>
      </thead>
      <tbody>
        ${commitmentRowsHtml}
      </tbody>
    </table>

    <h2>Top Models by Spend</h2>
    <table>
      <thead>
        <tr>
          <th>Model</th>
          <th class="num">Requests</th>
          <th class="num">Total Tokens</th>
          <th class="num">Spend</th>
          <th class="num">Share</th>
          <th class="num">Cache Hit</th>
        </tr>
      </thead>
      <tbody>
        ${modelRowsHtml}
      </tbody>
    </table>

    <div class="checksum-box">
      <div><strong>Accounting Period Lock &amp; Integrity Checksum (${escapeHtml(report.periodLock.billingMonth)})</strong></div>
      <div class="meta">Status: <strong>${escapeHtml(report.periodLock.status.toUpperCase())}</strong> (${escapeHtml(report.periodLock.checksumSource)})${report.periodLock.lockedBy ? ` · Locked by ${escapeHtml(report.periodLock.lockedBy)} at ${escapeHtml(report.periodLock.lockedAt)}` : ''}</div>
      <div class="mono">SHA-256: ${escapeHtml(report.periodLock.exportSha256)}</div>
      ${report.periodLock.disputeNotes ? `<div class="meta">Notes: ${escapeHtml(report.periodLock.disputeNotes)}</div>` : ''}
    </div>
  </div>
</body>
</html>`;
}

interface CommitmentsResponsePayload {
  generatedAt: string;
  billingMonth: string;
  summary: CommitmentsUtilizationResult['summary'];
  commitments: EnrichedCommitmentPool[];
  items: EnrichedCommitmentPool[];
  total: number;
  degraded: boolean;
  dataUnavailable: boolean;
  dataUnavailableReason: string | null;
  sourceHealth: TelemetrySourceHealth[];
}

type ExecutiveReportRouteOutcome =
  | { status: 200; report: ExecutiveReportPayload }
  | { status: 403 | 404; error: string; code: string };

export function registerFinOpsAdvancedRoutes(app: FastifyInstance, services: AppServices): void {
  const commitmentsCache = createScopedResponseCache<CommitmentsResponsePayload>(
    ANALYTICS_RESPONSE_CACHE_MAX_ENTRIES,
    ANALYTICS_RESPONSE_CACHE_TTL_MS,
  );
  const executiveReportCache = createScopedResponseCache<ExecutiveReportRouteOutcome>(
    ANALYTICS_RESPONSE_CACHE_MAX_ENTRIES,
    ANALYTICS_RESPONSE_CACHE_TTL_MS,
  );
  // -------------------------------------------------------------------------
  // 1. Enterprise Rate Cards (Effective-Dated Model Pricing History)
  // -------------------------------------------------------------------------
  app.get('/api/v1/finops/rate-cards', async (req, reply) => {
    const auth = enforceRoles(req, reply, RATE_CARD_READ_ROLES);
    if (!auth.allowed) return;

    const query = parseOrReply(RateCardsQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const [entries, catalog] = await Promise.all([
      services.repo.listModelPricingHistory(query.modelId || undefined),
      services.repo.listModels(),
    ]);
    const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));
    const rateCards = entries.map((entry) => {
      const canonical = resolveModelAlias(entry.modelId);
      const model = catalogById.get(canonical) ?? getDefaultModelPricing(canonical);
      return {
        ...entry,
        displayName: model?.displayName ?? entry.modelId,
        provider: model?.provider ?? inferModelProvider(entry.modelId, catalogById),
      };
    });

    return {
      generatedAt: new Date().toISOString(),
      rateCards,
      items: rateCards,
      total: rateCards.length,
    };
  });

  app.post('/api/v1/finops/rate-cards', async (req, reply) => {
    const auth = enforceRoles(req, reply, ORG_ADMIN_ONLY);
    if (!auth.allowed) return;

    const input = parseOrReply(CreateModelPricingHistoryInputSchema, req.body ?? {}, reply);
    if (!input) return;

    // Reject backdated rate-card mutations that would retroactively alter any locked billing period.
    const [closures, opsSettings] = await Promise.all([
      services.repo.listBillingPeriodClosures(),
      services.repo.getOpsSettings(),
    ]);
    const billingCycleStartDay = normalizeBillingCycleStartDay(
      opsSettings.billingCycleStartDay ?? 1,
    );
    const effectiveFromDate = String(input.effectiveFrom ?? '').slice(0, 10);
    const conflictingLock = closures.find((c) => {
      if (c.status !== 'locked') return false;
      const { nextStartDate } = getBillingMonthBounds(c.billingMonth, billingCycleStartDay);
      const periodEnd = addDaysToDateKey(nextStartDate, -1);
      return effectiveFromDate <= periodEnd;
    });
    if (conflictingLock) {
      return reply.code(409).send({
        error: `Cannot create rate card effective '${effectiveFromDate}' because billing period '${conflictingLock.billingMonth}' is locked. Unlock the period first or choose an effective date after the locked period.`,
        code: 'PERIOD_LOCKED',
        billingMonth: conflictingLock.billingMonth,
      });
    }

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const created = await services.repo.insertModelPricingHistory({
      ...input,
      createdBy: input.createdBy?.trim() || actorEmail,
    });
    bumpFinopsCacheEpoch(services);

    await recordAdminAudit(services, req, {
      action: 'finops.rate_card_created',
      targetType: 'rate_card',
      targetId: created.pricingId,
      summary: `Created rate card for ${created.modelId} (effective ${created.effectiveFrom}, discount ${created.contractedDiscountPct}%, category ${created.pricingCategory})`,
      after: created,
    });

    return reply.code(201).send(created);
  });

  // -------------------------------------------------------------------------
  // 2. CUD / GSU / Enterprise Commitment Pools & Live Utilization
  // -------------------------------------------------------------------------
  app.get('/api/v1/finops/commitments', async (req, reply) => {
    const auth = enforceRoles(req, reply, COMMITMENT_READ_ROLES);
    if (!auth.allowed) return;

    const query = parseOrReply(CommitmentsQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const now = new Date();
    const opsSettings = await services.repo.getOpsSettings();
    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(
      opsSettings.billingCycleStartDay ?? 1,
    );
    const monthKey = getMonthKey(now, timeZone, billingCycleStartDay);
    const useBigQuery = services.bqTelemetry.isFinOpsEnabled;
    const cacheKey = JSON.stringify({
      ...buildAnalyticsViewerKey(auth.authUser),
      status: query.status ?? null,
      provider: query.provider || null,
      monthKey,
      backend: useBigQuery ? 'bigquery' : 'sql',
      bqEpoch: useBigQuery ? (services.bqTelemetry.cacheEpoch ?? 0) : 0,
      finopsEpoch: getFinopsCacheEpoch(services),
      ops: {
        updatedAt: opsSettings.updatedAt ?? null,
        timeZone,
        billingCycleStartDay,
        vertexDirectTable: (
          opsSettings.bqAgyVertexDirectTable ||
          services.config.bqAgyVertexDirectTable ||
          ''
        ).trim(),
        vertexAuditTable: (
          opsSettings.bqAgyVertexAuditTable ||
          services.config.bqAgyVertexAuditTable ||
          ''
        ).trim(),
      },
    });

    return commitmentsCache.getOrLoad(
      cacheKey,
      async (): Promise<CommitmentsResponsePayload> => {
        const result = await computeCommitmentsUtilization(
          services,
          opsSettings,
          {
            status: query.status,
            provider: query.provider || undefined,
          },
          now,
        );

        return {
          generatedAt: now.toISOString(),
          billingMonth: result.billingMonth,
          summary: result.summary,
          commitments: result.commitments,
          items: result.commitments,
          total: result.commitments.length,
          degraded: result.degraded,
          dataUnavailable: result.dataUnavailable,
          dataUnavailableReason: result.dataUnavailableReason,
          sourceHealth: result.sourceHealth,
        };
      },
      {
        shouldCache: (res) => !res.degraded && !res.dataUnavailable,
      },
    );
  });

  app.post('/api/v1/finops/commitments', async (req, reply) => {
    const auth = enforceRoles(req, reply, ORG_ADMIN_ONLY);
    if (!auth.allowed) return;

    const input = parseOrReply(CreateCommitmentPoolInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const [closures, opsSettings] = await Promise.all([
      services.repo.listBillingPeriodClosures(),
      services.repo.getOpsSettings(),
    ]);
    const billingCycleStartDay = normalizeBillingCycleStartDay(
      opsSettings.billingCycleStartDay ?? 1,
    );
    const effectiveFromDate = String(input.effectiveFrom ?? '').slice(0, 10);
    const effectiveToDate = input.effectiveTo ? String(input.effectiveTo).slice(0, 10) : '';
    const conflictingLock = closures.find((c) => {
      if (c.status !== 'locked') return false;
      const { startDate: periodStart, nextStartDate } = getBillingMonthBounds(
        c.billingMonth,
        billingCycleStartDay,
      );
      const periodEnd = addDaysToDateKey(nextStartDate, -1);
      return effectiveFromDate <= periodEnd && (!effectiveToDate || effectiveToDate >= periodStart);
    });
    if (conflictingLock) {
      return reply.code(409).send({
        error: `Cannot create commitment pool covering '${effectiveFromDate}' because billing period '${conflictingLock.billingMonth}' is locked. Unlock the period first.`,
        code: 'PERIOD_LOCKED',
        billingMonth: conflictingLock.billingMonth,
      });
    }

    const created = await services.repo.createCommitmentPool(input);
    bumpFinopsCacheEpoch(services);
    await recordAdminAudit(services, req, {
      action: 'finops.commitment_created',
      targetType: 'commitment_pool',
      targetId: created.commitmentId,
      summary: `Created ${created.commitmentType} commitment pool '${created.name}' ($${created.monthlyCommitmentUsd}/mo, ${created.discountPct}% discount)`,
      after: created,
    });

    return reply.code(201).send(created);
  });

  app.delete<{ Params: { commitmentId: string } }>(
    '/api/v1/finops/commitments/:commitmentId',
    async (req, reply) => {
      const auth = enforceRoles(req, reply, ORG_ADMIN_ONLY);
      if (!auth.allowed) return;

      const commitmentId = req.params.commitmentId?.trim() ?? '';
      const existing = await services.repo.getCommitmentPool(commitmentId);
      if (!existing) {
        return reply.code(404).send({
          error: `Commitment pool '${commitmentId}' not found`,
          code: 'COMMITMENT_NOT_FOUND',
        });
      }

      const [closures, opsSettings] = await Promise.all([
        services.repo.listBillingPeriodClosures(),
        services.repo.getOpsSettings(),
      ]);
      const billingCycleStartDay = normalizeBillingCycleStartDay(
        opsSettings.billingCycleStartDay ?? 1,
      );
      const effectiveFromDate = String(existing.effectiveFrom ?? '').slice(0, 10);
      const effectiveToDate = existing.effectiveTo ? String(existing.effectiveTo).slice(0, 10) : '';
      const conflictingLock = closures.find((c) => {
        if (c.status !== 'locked') return false;
        const { startDate: periodStart, nextStartDate } = getBillingMonthBounds(
          c.billingMonth,
          billingCycleStartDay,
        );
        const periodEnd = addDaysToDateKey(nextStartDate, -1);
        return (
          effectiveFromDate <= periodEnd && (!effectiveToDate || effectiveToDate >= periodStart)
        );
      });
      if (conflictingLock) {
        return reply.code(409).send({
          error: `Cannot delete commitment pool '${existing.name}' because billing period '${conflictingLock.billingMonth}' is locked. Unlock the period first.`,
          code: 'PERIOD_LOCKED',
          billingMonth: conflictingLock.billingMonth,
        });
      }

      await services.repo.deleteCommitmentPool(commitmentId);
      bumpFinopsCacheEpoch(services);
      await recordAdminAudit(services, req, {
        action: 'finops.commitment_deleted',
        targetType: 'commitment_pool',
        targetId: commitmentId,
        summary: `Deleted commitment pool '${existing.name}' (${commitmentId})`,
        before: existing,
      });

      return { deleted: true, commitmentId };
    },
  );

  // -------------------------------------------------------------------------
  // 3. Billing Period Accounting Locks & FX Freeze
  // -------------------------------------------------------------------------
  app.get('/api/v1/finops/period-locks', async (req, reply) => {
    const auth = enforceRoles(req, reply, PERIOD_LOCK_READ_ROLES);
    if (!auth.allowed) return;

    const rawQuery = (req.query ?? {}) as Record<string, unknown>;
    const requestedBuId = typeof rawQuery.buId === 'string' ? rawQuery.buId.trim() : '';
    const isBuAdmin = auth.authUser?.role === 'bu_admin';
    if (isBuAdmin && requestedBuId && requestedBuId !== auth.authUser!.buId) {
      return reply.code(403).send({
        error: 'BU admins can only view billing period locks for their own business unit',
        code: 'FORBIDDEN_BU_SCOPE',
      });
    }

    const closures = await services.repo.listBillingPeriodClosures();
    const mapped = closures.map((c) => {
      if (!isBuAdmin) {
        return {
          ...c,
          displayCurrency: c.frozenCurrency,
          exchangeRateToUsd: c.frozenFxRate,
        };
      }
      const selected = c.snapshot
        ? selectClosedSnapshotRowsForScope(c.snapshot, 'bu', auth.authUser!.buId)
        : null;
      if (c.snapshot && selected?.eligible) {
        const buSpendUsd = Number(
          selected.rows.reduce((sum, r) => sum + (r.actualSpendUsd ?? 0), 0).toFixed(4),
        );
        const buBudgetUsd = Number(
          selected.rows.reduce((sum, r) => sum + (r.effectiveBudgetUsd ?? 0), 0).toFixed(4),
        );
        const buAllocatedUsd = Number(
          selected.rows.reduce((sum, r) => sum + (r.allocatedBudgetUsd ?? 0), 0).toFixed(4),
        );
        const buTopUpsUsd = Number(
          selected.rows.reduce((sum, r) => sum + (r.topUpsGrantedUsd ?? 0), 0).toFixed(4),
        );
        return {
          ...c,
          totalSpendUsd: buSpendUsd,
          totalBudgetUsd: buBudgetUsd,
          disputeNotes: null,
          exportSha256: null,
          snapshot: {
            ...c.snapshot,
            costCenters: selected.rows,
            totalSpendUsd: buSpendUsd,
            totalBudgetUsd: buBudgetUsd,
            totalAllocatedBudgetUsd: buAllocatedUsd,
            totalTopUpsGrantedUsd: buTopUpsUsd,
            unattributedSpendUsd: 0,
          },
          displayCurrency: c.frozenCurrency,
          exchangeRateToUsd: c.frozenFxRate,
        };
      }
      return {
        ...c,
        totalSpendUsd: 0,
        totalBudgetUsd: 0,
        disputeNotes: null,
        exportSha256: null,
        snapshot: null,
        displayCurrency: c.frozenCurrency,
        exchangeRateToUsd: c.frozenFxRate,
      };
    });

    return {
      generatedAt: new Date().toISOString(),
      periodLocks: mapped,
      closures: mapped,
      items: mapped,
      total: mapped.length,
    };
  });

  app.post('/api/v1/finops/period-locks', async (req, reply) => {
    const auth = enforceRoles(req, reply, ORG_ADMIN_ONLY);
    if (!auth.allowed) return;

    const input = parseOrReply(PeriodLockPostInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const [existing, opsSettings] = await Promise.all([
      services.repo.getBillingPeriodClosure(input.billingMonth),
      services.repo.getOpsSettings(),
    ]);

    const isLocking = input.status === 'locked';
    const billingCycleStartDay = normalizeBillingCycleStartDay(
      opsSettings.billingCycleStartDay ?? 1,
    );
    const { startDate: boundsStart, nextStartDate: boundsNext } = getBillingMonthBounds(
      input.billingMonth,
      billingCycleStartDay,
    );
    const boundsEnd = addDaysToDateKey(boundsNext, -1);

    const frozenCurrency: DisplayCurrency =
      input.frozenCurrency ??
      input.displayCurrency ??
      existing?.frozenCurrency ??
      opsSettings.displayCurrency ??
      'USD';
    const frozenFxRate =
      input.frozenFxRate ??
      input.exchangeRateToUsd ??
      (frozenCurrency === 'USD'
        ? 1
        : existing?.status === 'locked' &&
            input.frozenCurrency === undefined &&
            input.displayCurrency === undefined
          ? existing.frozenFxRate
          : frozenCurrency === (opsSettings.displayCurrency ?? 'USD')
            ? (opsSettings.exchangeRateToUsd ?? 1)
            : (existing?.frozenFxRate ?? 1));
    const disputeNotes =
      input.disputeNotes !== undefined ? input.disputeNotes : (existing?.disputeNotes ?? null);

    let totalSpendUsd: number;
    let totalBudgetUsd: number;
    let periodStart = boundsStart;
    let periodEnd = boundsEnd;
    let costCentersForChecksum: PeriodChargebackCostCenterRow[] = [];
    let snapshotToSave: BillingPeriodClosureSnapshot | null = null;
    let preserveExistingChecksum = false;

    if (isLocking && existing?.status === 'locked') {
      const requestedCurrency = input.frozenCurrency ?? input.displayCurrency;
      const requestedFxRate = input.frozenFxRate ?? input.exchangeRateToUsd;
      const currencyChanged =
        requestedCurrency !== undefined && requestedCurrency !== existing.frozenCurrency;
      const fxChanged =
        requestedFxRate !== undefined && Math.abs(requestedFxRate - existing.frozenFxRate) > 1e-9;
      const spendChanged =
        input.totalSpendUsd !== undefined &&
        Math.abs(input.totalSpendUsd - existing.totalSpendUsd) > 1e-9;
      const budgetChanged =
        input.totalBudgetUsd !== undefined &&
        Math.abs(input.totalBudgetUsd - existing.totalBudgetUsd) > 1e-9;
      if (currencyChanged || fxChanged || spendChanged || budgetChanged) {
        return reply.code(409).send({
          error: `Billing period '${input.billingMonth}' is already locked. Unlock it first before modifying totals, currency, or FX rate.`,
          code: 'PERIOD_LOCKED',
          billingMonth: input.billingMonth,
        });
      }
    }

    if (isLocking && existing?.status === 'locked' && existing.snapshot) {
      // Preserve the frozen snapshot when updating an already-locked period (e.g. disputeNotes)
      // so today's edited budgets or top-ups never overwrite a closed statement.
      const prevSnap = existing.snapshot;
      totalSpendUsd =
        input.totalSpendUsd !== undefined ? input.totalSpendUsd : existing.totalSpendUsd;
      totalBudgetUsd =
        input.totalBudgetUsd !== undefined ? input.totalBudgetUsd : existing.totalBudgetUsd;
      periodStart = prevSnap.periodStart ?? boundsStart;
      periodEnd = prevSnap.periodEnd ?? boundsEnd;
      costCentersForChecksum = prevSnap.costCenters;
      snapshotToSave = {
        ...prevSnap,
        totalSpendUsd,
        totalBudgetUsd,
        displayCurrency: frozenCurrency,
        exchangeRateToUsd: frozenFxRate,
        periodStart,
        periodEnd,
      };
      preserveExistingChecksum =
        Boolean(existing.exportSha256) &&
        frozenCurrency === existing.frozenCurrency &&
        frozenFxRate === existing.frozenFxRate &&
        totalSpendUsd === existing.totalSpendUsd &&
        totalBudgetUsd === existing.totalBudgetUsd;
    } else if (isLocking) {
      const snapshot = await computePeriodChargebackSnapshot(
        services,
        input.billingMonth,
        opsSettings,
      );
      if (snapshot.dataUnavailable) {
        return reply.code(503).send({
          error: snapshot.dataUnavailableReason ?? DEFAULT_DATA_UNAVAILABLE_REASON,
          code: 'DATA_UNAVAILABLE',
        });
      }
      totalSpendUsd =
        input.totalSpendUsd !== undefined ? input.totalSpendUsd : snapshot.totalSpendUsd;
      totalBudgetUsd =
        input.totalBudgetUsd !== undefined ? input.totalBudgetUsd : snapshot.totalBudgetUsd;
      periodStart = snapshot.periodStart;
      periodEnd = snapshot.periodEnd;
      costCentersForChecksum = snapshot.costCenters;
      snapshotToSave = {
        costCenters: snapshot.costCenters,
        totalSpendUsd,
        totalBudgetUsd,
        totalAllocatedBudgetUsd: snapshot.totalAllocatedBudgetUsd,
        totalTopUpsGrantedUsd: snapshot.totalTopUpsGrantedUsd,
        unattributedSpendUsd: snapshot.unattributedSpendUsd,
        displayCurrency: frozenCurrency,
        exchangeRateToUsd: frozenFxRate,
        periodStart,
        periodEnd,
      };
    } else {
      totalSpendUsd =
        input.totalSpendUsd !== undefined ? input.totalSpendUsd : (existing?.totalSpendUsd ?? 0);
      totalBudgetUsd =
        input.totalBudgetUsd !== undefined ? input.totalBudgetUsd : (existing?.totalBudgetUsd ?? 0);
      costCentersForChecksum = existing?.snapshot?.costCenters ?? [];
      snapshotToSave = null;
    }

    const nowIso = new Date().toISOString();
    const exportSha256 = isLocking
      ? preserveExistingChecksum
        ? existing!.exportSha256!
        : computeDeterministicChargebackSha256({
            billingMonth: input.billingMonth,
            frozenCurrency,
            frozenFxRate,
            totalSpendUsd,
            totalBudgetUsd,
            costCenters: costCentersForChecksum,
          })
      : null;

    const saved: BillingPeriodClosure = await services.repo.upsertBillingPeriodClosure({
      billingMonth: input.billingMonth,
      status: input.status,
      frozenCurrency,
      frozenFxRate,
      totalSpendUsd,
      totalBudgetUsd,
      disputeNotes,
      exportSha256,
      lockedBy: isLocking ? actorEmail : null,
      lockedAt: isLocking ? nowIso : null,
      snapshot: snapshotToSave,
    });
    bumpFinopsCacheEpoch(services);

    await recordAdminAudit(services, req, {
      action: isLocking ? 'finops.period_locked' : 'finops.period_unlocked',
      targetType: 'billing_period',
      targetId: saved.billingMonth,
      summary: isLocking
        ? `Locked billing period ${saved.billingMonth} (${saved.frozenCurrency} @ ${saved.frozenFxRate}, spend $${saved.totalSpendUsd.toFixed(2)}, sha256=${saved.exportSha256?.slice(0, 12)}...)`
        : `Unlocked billing period ${saved.billingMonth}`,
      before: existing,
      after: saved,
    });

    return {
      ...saved,
      displayCurrency: saved.frozenCurrency,
      exchangeRateToUsd: saved.frozenFxRate,
      chargebackSummary: {
        periodStart,
        periodEnd,
        costCentersCount: costCentersForChecksum.length,
        totalSpendUsd: saved.totalSpendUsd,
        totalBudgetUsd: saved.totalBudgetUsd,
      },
    };
  });

  // -------------------------------------------------------------------------
  // 4. Atomic Budget Cap Rebalancing Between Scopes
  // -------------------------------------------------------------------------
  app.post('/api/v1/finops/rebalance', async (req, reply) => {
    const auth = enforceRoles(req, reply, ORG_ADMIN_ONLY);
    if (!auth.allowed) return;

    const input = parseOrReply(RebalanceBudgetInputSchema, req.body ?? {}, reply);
    if (!input) return;

    if (
      input.fromScopeType === input.toScopeType &&
      input.fromScopeId === input.toScopeId
    ) {
      return reply.code(400).send({
        error: 'Source and destination scopes must be different',
        code: 'SAME_SCOPE_REBALANCE',
      });
    }
    if (input.fromScopeType !== input.toScopeType) {
      return reply.code(400).send({
        error: `Cross-tier budget rebalancing (${input.fromScopeType} -> ${input.toScopeType}) is not allowed; source and destination must share the same scope tier.`,
        code: 'CROSS_TIER_REBALANCE_FORBIDDEN',
      });
    }
    const maxDestMonthlyLimitUsd =
      input.toScopeType === 'user'
        ? MAX_REBALANCE_USER_MONTHLY_LIMIT_USD
        : MAX_REBALANCE_SCOPE_MONTHLY_LIMIT_USD;

    const [fromEntity, toEntity, fromPolicy, toPolicy, opsSettings] = await Promise.all([
      resolveScopeDisplayName(services, input.fromScopeType, input.fromScopeId),
      resolveScopeDisplayName(services, input.toScopeType, input.toScopeId),
      services.repo.getBudgetPolicy(input.fromScopeType, input.fromScopeId),
      services.repo.getBudgetPolicy(input.toScopeType, input.toScopeId),
      services.repo.getOpsSettings(),
    ]);

    if (!fromEntity.exists) {
      return reply.code(404).send({
        error: `Source scope ${input.fromScopeType}:${input.fromScopeId} not found`,
        code: 'SCOPE_NOT_FOUND',
      });
    }
    if (!toEntity.exists) {
      return reply.code(404).send({
        error: `Destination scope ${input.toScopeType}:${input.toScopeId} not found`,
        code: 'SCOPE_NOT_FOUND',
      });
    }
    if (!fromPolicy) {
      return reply.code(404).send({
        error: `No budget policy exists for source scope ${input.fromScopeType}:${input.fromScopeId}`,
        code: 'POLICY_NOT_FOUND',
      });
    }
    if (!toPolicy) {
      return reply.code(404).send({
        error: `No budget policy exists for destination scope ${input.toScopeType}:${input.toScopeId}`,
        code: 'POLICY_NOT_FOUND',
      });
    }
    if (fromPolicy.monthlyUncapped) {
      return reply.code(400).send({
        error: `Cannot rebalance cap from uncapped source scope ${input.fromScopeType}:${input.fromScopeId}`,
        code: 'SOURCE_SCOPE_UNCAPPED',
      });
    }
    if (toPolicy.monthlyUncapped) {
      return reply.code(400).send({
        error: `Cannot rebalance cap into uncapped destination scope ${input.toScopeType}:${input.toScopeId}`,
        code: 'TARGET_SCOPE_UNCAPPED',
      });
    }

    const now = new Date();
    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(
      opsSettings.billingCycleStartDay ?? 1,
    );
    const { monthStartIso, dayStartIso } = getPeriodKeys(now, timeZone, billingCycleStartDay);

    const [sqlRollup, bqRollup, redisSnap] = await Promise.all([
      services.repo.getScopeSpendSummary({ monthStartIso, dayStartIso }),
      services.bqTelemetry.isFinOpsEnabled
        ? services.bqTelemetry
            .getScopeSpendSummary({ monthStartIso, dayStartIso })
            .catch(() => ({
              monthlyByUser: new Map(),
              dailyByUser: new Map(),
              monthlyByTeam: new Map(),
              monthlyByBu: new Map(),
              monthlyByOrg: new Map(),
            }))
        : Promise.resolve({
            monthlyByUser: new Map(),
            dailyByUser: new Map(),
            monthlyByTeam: new Map(),
            monthlyByBu: new Map(),
            monthlyByOrg: new Map(),
          }),
      services.budgetEngine.getLiveRedisSpendSnapshot(
        {
          orgIds: [
            ...(input.fromScopeType === 'org' ? [input.fromScopeId] : []),
            ...(input.toScopeType === 'org' ? [input.toScopeId] : []),
          ],
          buIds: [
            ...(input.fromScopeType === 'bu' ? [input.fromScopeId] : []),
            ...(input.toScopeType === 'bu' ? [input.toScopeId] : []),
          ],
          teamIds: [
            ...(input.fromScopeType === 'team' ? [input.fromScopeId] : []),
            ...(input.toScopeType === 'team' ? [input.toScopeId] : []),
          ],
          userIds: [
            ...(input.fromScopeType === 'user' ? [input.fromScopeId] : []),
            ...(input.toScopeType === 'user' ? [input.toScopeId] : []),
          ],
        },
        now,
      ),
    ]);

    const getCurrentSpendUsd = (scopeType: ScopeType, scopeId: string): number => {
      if (scopeType === 'org') {
        const micro = Math.max(
          sqlRollup.monthlyByOrg.get(scopeId)?.spendMicroUsd ?? 0,
          bqRollup.monthlyByOrg.get(scopeId)?.spendMicroUsd ?? 0,
          redisSnap.monthlyByOrg.get(scopeId) ?? 0,
        );
        const inflight = Math.max(
          redisSnap.inflightMonthlyByOrg.get(scopeId) ?? 0,
          services.budgetEngine.getLocalInflightMicroUsd(
            'org_monthly',
            scopeId,
            now,
            billingCycleStartDay,
            timeZone,
          ),
        );
        return microUsdToUsd(micro + inflight);
      }
      if (scopeType === 'bu') {
        const micro = Math.max(
          sqlRollup.monthlyByBu.get(scopeId)?.spendMicroUsd ?? 0,
          bqRollup.monthlyByBu.get(scopeId)?.spendMicroUsd ?? 0,
          redisSnap.monthlyByBu.get(scopeId) ?? 0,
        );
        const inflight = Math.max(
          redisSnap.inflightMonthlyByBu.get(scopeId) ?? 0,
          services.budgetEngine.getLocalInflightMicroUsd(
            'bu_monthly',
            scopeId,
            now,
            billingCycleStartDay,
            timeZone,
          ),
        );
        return microUsdToUsd(micro + inflight);
      }
      if (scopeType === 'team') {
        const micro = Math.max(
          sqlRollup.monthlyByTeam.get(scopeId)?.spendMicroUsd ?? 0,
          bqRollup.monthlyByTeam.get(scopeId)?.spendMicroUsd ?? 0,
          redisSnap.monthlyByTeam.get(scopeId) ?? 0,
        );
        const inflight = Math.max(
          redisSnap.inflightMonthlyByTeam.get(scopeId) ?? 0,
          services.budgetEngine.getLocalInflightMicroUsd(
            'team_monthly',
            scopeId,
            now,
            billingCycleStartDay,
            timeZone,
          ),
        );
        return microUsdToUsd(micro + inflight);
      }
      const micro = Math.max(
        sqlRollup.monthlyByUser.get(scopeId)?.spendMicroUsd ?? 0,
        bqRollup.monthlyByUser.get(scopeId)?.spendMicroUsd ?? 0,
        redisSnap.monthlyByUser.get(scopeId) ?? 0,
      );
      const inflight = Math.max(
        redisSnap.inflightMonthlyByUser.get(scopeId) ?? 0,
        services.budgetEngine.getLocalInflightMicroUsd(
          'user_monthly',
          scopeId,
          now,
          billingCycleStartDay,
          timeZone,
        ),
      );
      return microUsdToUsd(micro + inflight);
    };

    const fromSpendUsd = getCurrentSpendUsd(input.fromScopeType, input.fromScopeId);
    const toSpendUsd = getCurrentSpendUsd(input.toScopeType, input.toScopeId);
    const availableHeadroomUsd = Number(
      Math.max(0, fromPolicy.monthlyUsdLimit - fromSpendUsd).toFixed(4),
    );

    if (input.amountUsd > availableHeadroomUsd + 1e-6) {
      return reply.code(400).send({
        error: `Insufficient unspent headroom in source scope '${fromEntity.name}': requested $${input.amountUsd.toFixed(2)}, available headroom is $${availableHeadroomUsd.toFixed(2)} (cap $${fromPolicy.monthlyUsdLimit.toFixed(2)}, spent $${fromSpendUsd.toFixed(2)})`,
        code: 'INSUFFICIENT_HEADROOM',
        availableHeadroomUsd,
        requestedAmountUsd: input.amountUsd,
        fromMonthlyUsdLimit: fromPolicy.monthlyUsdLimit,
        fromSpendUsd: Number(fromSpendUsd.toFixed(4)),
      });
    }

    const fromNewLimitUsd = Number(Math.max(0, fromPolicy.monthlyUsdLimit - input.amountUsd).toFixed(4));
    const toNewLimitUsd = Number((toPolicy.monthlyUsdLimit + input.amountUsd).toFixed(4));
    if (toNewLimitUsd > maxDestMonthlyLimitUsd) {
      return reply.code(400).send({
        error: `Destination scope '${toEntity.name}' monthly limit ($${toNewLimitUsd.toFixed(2)}) would exceed the maximum allowed limit of $${maxDestMonthlyLimitUsd.toFixed(2)}.`,
        code: 'REBALANCE_CEILING_EXCEEDED',
      });
    }

    if (input.dryRun) {
      return {
        dryRun: true,
        applied: false,
        amountUsd: input.amountUsd,
        reason: input.reason,
        from: {
          scopeType: input.fromScopeType,
          scopeId: input.fromScopeId,
          scopeName: fromEntity.name,
          currentSpendUsd: Number(fromSpendUsd.toFixed(4)),
          availableHeadroomUsd,
          previousMonthlyUsdLimit: fromPolicy.monthlyUsdLimit,
          newMonthlyUsdLimit: fromNewLimitUsd,
        },
        to: {
          scopeType: input.toScopeType,
          scopeId: input.toScopeId,
          scopeName: toEntity.name,
          currentSpendUsd: Number(toSpendUsd.toFixed(4)),
          previousMonthlyUsdLimit: toPolicy.monthlyUsdLimit,
          newMonthlyUsdLimit: toNewLimitUsd,
        },
      };
    }

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const enforcementScopeFor = (scopeType: ScopeType) =>
      scopeType === 'org'
        ? ('org_monthly' as const)
        : scopeType === 'bu'
          ? ('bu_monthly' as const)
          : scopeType === 'team'
            ? ('team_monthly' as const)
            : ('user_monthly' as const);

    let txResult: {
      previousFromPolicy: BudgetPolicy;
      previousToPolicy: BudgetPolicy;
      updatedFrom: BudgetPolicy;
      updatedTo: BudgetPolicy;
      verifiedFromSpendUsd: number;
      verifiedAvailableHeadroomUsd: number;
    };
    try {
      txResult = await services.repo.withTransaction(async () => {
        await services.repo.lockScopePairForRebalance(
          { scopeType: input.fromScopeType, scopeId: input.fromScopeId },
          { scopeType: input.toScopeType, scopeId: input.toScopeId },
        );
        const freshFromPolicy = await services.repo.getBudgetPolicy(
          input.fromScopeType,
          input.fromScopeId,
        );
          const freshToPolicy = await services.repo.getBudgetPolicy(
            input.toScopeType,
            input.toScopeId,
          );
          if (!freshFromPolicy) {
            throw new RebalancePreconditionError(
              404,
              'POLICY_NOT_FOUND',
              `No budget policy exists for source scope ${input.fromScopeType}:${input.fromScopeId}`,
            );
          }
          if (!freshToPolicy) {
            throw new RebalancePreconditionError(
              404,
              'POLICY_NOT_FOUND',
              `No budget policy exists for destination scope ${input.toScopeType}:${input.toScopeId}`,
            );
          }
          if (freshFromPolicy.monthlyUncapped) {
            throw new RebalancePreconditionError(
              400,
              'SOURCE_SCOPE_UNCAPPED',
              `Cannot rebalance cap from uncapped source scope ${input.fromScopeType}:${input.fromScopeId}`,
            );
          }
          if (freshToPolicy.monthlyUncapped) {
            throw new RebalancePreconditionError(
              400,
              'TARGET_SCOPE_UNCAPPED',
              `Cannot rebalance cap into uncapped destination scope ${input.toScopeType}:${input.toScopeId}`,
            );
          }

          const freshSqlSpendMicro = await services.repo.getSingleScopeSpendMicroUsd(
            enforcementScopeFor(input.fromScopeType),
            input.fromScopeId,
            monthStartIso,
          );
          const freshInflightMicro = services.budgetEngine.getLocalInflightMicroUsd(
            enforcementScopeFor(input.fromScopeType),
            input.fromScopeId,
            now,
            billingCycleStartDay,
            timeZone,
          );
          const verifiedFromSpendUsd = Math.max(
            fromSpendUsd,
            microUsdToUsd(freshSqlSpendMicro + freshInflightMicro),
          );
          const verifiedAvailableHeadroomUsd = Number(
            Math.max(0, freshFromPolicy.monthlyUsdLimit - verifiedFromSpendUsd).toFixed(4),
          );

          if (input.amountUsd > verifiedAvailableHeadroomUsd + 1e-6) {
            throw new RebalanceInsufficientHeadroomError({
              message: `Insufficient unspent headroom in source scope '${fromEntity.name}': requested $${input.amountUsd.toFixed(2)}, available headroom is $${verifiedAvailableHeadroomUsd.toFixed(2)} (cap $${freshFromPolicy.monthlyUsdLimit.toFixed(2)}, spent $${verifiedFromSpendUsd.toFixed(2)})`,
              availableHeadroomUsd: verifiedAvailableHeadroomUsd,
              fromMonthlyUsdLimit: freshFromPolicy.monthlyUsdLimit,
              fromSpendUsd: Number(verifiedFromSpendUsd.toFixed(4)),
            });
          }

          const txFromNewLimitUsd = Number(
            Math.max(0, freshFromPolicy.monthlyUsdLimit - input.amountUsd).toFixed(4),
          );
          const txToNewLimitUsd = Number(
            (freshToPolicy.monthlyUsdLimit + input.amountUsd).toFixed(4),
          );
          if (txToNewLimitUsd > maxDestMonthlyLimitUsd) {
            throw new RebalancePreconditionError(
              400,
              'REBALANCE_CEILING_EXCEEDED',
              `Destination scope '${toEntity.name}' monthly limit ($${txToNewLimitUsd.toFixed(2)}) would exceed the maximum allowed limit of $${maxDestMonthlyLimitUsd.toFixed(2)}.`,
            );
          }

          const nextFrom = await services.repo.upsertBudgetPolicy(
            input.fromScopeType,
            input.fromScopeId,
            buildPreservedPolicyPatch(freshFromPolicy, txFromNewLimitUsd, actorEmail),
          );
          const nextTo = await services.repo.upsertBudgetPolicy(
            input.toScopeType,
            input.toScopeId,
            buildPreservedPolicyPatch(freshToPolicy, txToNewLimitUsd, actorEmail),
          );
          return {
            previousFromPolicy: freshFromPolicy,
            previousToPolicy: freshToPolicy,
            updatedFrom: nextFrom,
            updatedTo: nextTo,
            verifiedFromSpendUsd,
            verifiedAvailableHeadroomUsd,
          };
        });
    } catch (err) {
      if (err instanceof RebalanceInsufficientHeadroomError) {
        return reply.code(400).send({
          error: err.message,
          code: 'INSUFFICIENT_HEADROOM',
          availableHeadroomUsd: err.availableHeadroomUsd,
          requestedAmountUsd: input.amountUsd,
          fromMonthlyUsdLimit: err.fromMonthlyUsdLimit,
          fromSpendUsd: err.fromSpendUsd,
        });
      }
      if (err instanceof RebalancePreconditionError) {
        return reply.code(err.statusCode).send({
          error: err.message,
          code: err.code,
        });
      }
      throw err;
    }

    const {
      previousFromPolicy,
      previousToPolicy,
      updatedFrom,
      updatedTo,
      verifiedFromSpendUsd,
      verifiedAvailableHeadroomUsd,
    } = txResult;

    await Promise.all([
      services.budgetEngine.syncPolicyToRedis(updatedFrom),
      services.budgetEngine.syncPolicyToRedis(updatedTo),
    ]);
    if (updatedFrom.scopeType === 'user') {
      await Promise.all([
        syncUserKeyLimitsToLiteLlm(services, updatedFrom.scopeId, updatedFrom),
        syncUserKeyLimitsToLiteLlm(services, updatedTo.scopeId, updatedTo),
      ]).catch((err) => {
        req.log.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'Non-fatal LiteLLM key limit sync failure after rebalance',
        );
      });
    } else if (updatedFrom.scopeType === 'team') {
      await Promise.all([
        syncTeamToLiteLlm(services, updatedFrom.scopeId, updatedFrom),
        syncTeamToLiteLlm(services, updatedTo.scopeId, updatedTo),
      ]).catch((err) => {
        req.log.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'Non-fatal LiteLLM team sync failure after rebalance',
        );
      });
    }
    await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});
    bumpFinopsCacheEpoch(services);

    await recordAdminAudit(services, req, {
      action: 'budget.rebalanced',
      targetType: 'budget_rebalance',
      targetId: `${input.fromScopeType}:${input.fromScopeId}->${input.toScopeType}:${input.toScopeId}`,
      summary: `Rebalanced $${input.amountUsd.toFixed(2)} from ${fromEntity.name} ($${previousFromPolicy.monthlyUsdLimit} -> $${updatedFrom.monthlyUsdLimit}) to ${toEntity.name} ($${previousToPolicy.monthlyUsdLimit} -> $${updatedTo.monthlyUsdLimit}): ${input.reason}`,
      before: {
        from: {
          scopeType: input.fromScopeType,
          scopeId: input.fromScopeId,
          monthlyUsdLimit: previousFromPolicy.monthlyUsdLimit,
        },
        to: {
          scopeType: input.toScopeType,
          scopeId: input.toScopeId,
          monthlyUsdLimit: previousToPolicy.monthlyUsdLimit,
        },
      },
      after: {
        amountUsd: input.amountUsd,
        reason: input.reason,
        from: {
          scopeType: input.fromScopeType,
          scopeId: input.fromScopeId,
          monthlyUsdLimit: updatedFrom.monthlyUsdLimit,
        },
        to: {
          scopeType: input.toScopeType,
          scopeId: input.toScopeId,
          monthlyUsdLimit: updatedTo.monthlyUsdLimit,
        },
      },
    });

    return {
      dryRun: false,
      applied: true,
      rebalancedAt: now.toISOString(),
      amountUsd: input.amountUsd,
      reason: input.reason,
      from: {
        scopeType: input.fromScopeType,
        scopeId: input.fromScopeId,
        scopeName: fromEntity.name,
        currentSpendUsd: Number(verifiedFromSpendUsd.toFixed(4)),
        availableHeadroomUsd: verifiedAvailableHeadroomUsd,
        previousMonthlyUsdLimit: previousFromPolicy.monthlyUsdLimit,
        newMonthlyUsdLimit: updatedFrom.monthlyUsdLimit,
        policy: updatedFrom,
      },
      to: {
        scopeType: input.toScopeType,
        scopeId: input.toScopeId,
        scopeName: toEntity.name,
        currentSpendUsd: Number(toSpendUsd.toFixed(4)),
        previousMonthlyUsdLimit: previousToPolicy.monthlyUsdLimit,
        newMonthlyUsdLimit: updatedTo.monthlyUsdLimit,
        policy: updatedTo,
      },
    };
  });

  // -------------------------------------------------------------------------
  // 5. Self-Contained Executive Print-to-PDF HTML / JSON FinOps Report
  // -------------------------------------------------------------------------
  app.get('/api/v1/finops/executive-report', async (req, reply) => {
    const auth = enforceRoles(req, reply, RATE_CARD_READ_ROLES);
    if (!auth.allowed) return;

    const query = parseOrReply(ExecutiveReportQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const now = new Date();
    const opsSettings = await services.repo.getOpsSettings();
    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(
      opsSettings.billingCycleStartDay ?? 1,
    );
    const currentBillingMonth = getMonthKey(now, timeZone, billingCycleStartDay);
    const { monthStartIso } = getPeriodKeys(now, timeZone, billingCycleStartDay);

    const { todayKey, sinceIso, untilIso, dayKeys, rangeStartDate, rangeEndDate } =
      resolveUsageWindow(query, now, timeZone, billingCycleStartDay);
    const targetBillingMonth =
      query.month ??
      getMonthKey(new Date(`${rangeEndDate}T00:00:00Z`), 'UTC', billingCycleStartDay);
    const forecastSinceIso = getLocalMidnightIsoInTz(
      addDaysToDateKey(todayKey, -FORECAST_HISTORY_DAYS),
      timeZone,
    );
    const isHistoricalWindow = rangeEndDate < todayKey;
    const fetchSinceIso = isHistoricalWindow
      ? sinceIso
      : [sinceIso, monthStartIso, forecastSinceIso].sort()[0];
    const fetchUntilIso = isHistoricalWindow ? untilIso : undefined;

    const existingClosure = await services.repo.getBillingPeriodClosure(targetBillingMonth);
    const useBigQuery = services.bqTelemetry.isFinOpsEnabled;
    const cacheKey = JSON.stringify({
      ...buildAnalyticsViewerKey(auth.authUser),
      scope: { scopeType: query.scopeType ?? null, scopeId: query.scopeId ?? null },
      period: {
        range: query.range,
        month: query.month ?? null,
        from: query.from ?? null,
        to: query.to ?? null,
      },
      since: sinceIso,
      until: untilIso,
      todayKey,
      targetBillingMonth,
      closureStatus: existingClosure?.status ?? 'open',
      closureUpdatedAt: existingClosure?.updatedAt ?? null,
      closureHasSnapshot: Boolean(existingClosure?.snapshot),
      backend: useBigQuery ? 'bigquery' : 'sql',
      bqEpoch: useBigQuery ? (services.bqTelemetry.cacheEpoch ?? 0) : 0,
      finopsEpoch: getFinopsCacheEpoch(services),
      ops: {
        updatedAt: opsSettings.updatedAt ?? null,
        timeZone,
        billingCycleStartDay,
        displayCurrency: opsSettings.displayCurrency ?? 'USD',
        exchangeRateToUsd: opsSettings.exchangeRateToUsd ?? 1,
        seatBenchmarkUsdPerUser: opsSettings.seatBenchmarkUsdPerUser ?? 30,
        seatPriceConfirmed: Boolean(opsSettings.seatPriceConfirmed),
        vertexDirectTable: (
          opsSettings.bqAgyVertexDirectTable ||
          services.config.bqAgyVertexDirectTable ||
          ''
        ).trim(),
        vertexAuditTable: (
          opsSettings.bqAgyVertexAuditTable ||
          services.config.bqAgyVertexAuditTable ||
          ''
        ).trim(),
      },
    });

    const outcome = await executiveReportCache.getOrLoad(
      cacheKey,
      async (): Promise<ExecutiveReportRouteOutcome> => {
    const [tree, catalog, allOrgUsers] = await Promise.all([
      buildHierarchyTree(services, { includeUsers: false, authUser: auth.authUser }),
      services.repo.listModels(),
      services.repo.listUsers(),
    ]);
    const allActiveUsers = allOrgUsers.filter((u) => u.status === 'active');

    const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));
    const primaryOrg = tree.organizations[0];
    const buById = new Map(
      tree.organizations.flatMap((o) => o.businessUnits.map((b) => [b.buId, b] as const)),
    );
    const teamById = new Map(
      tree.organizations.flatMap((o) =>
        o.businessUnits.flatMap((b) => b.teams.map((t) => [t.teamId, t] as const)),
      ),
    );

    let scopeType: 'org' | 'bu' | 'team' = query.scopeType ?? 'org';
    let scopeId = query.scopeId ?? primaryOrg?.orgId ?? 'org-enterprise';
    let clamped = false;

    if (auth.authUser?.role === 'bu_admin') {
      if (scopeType === 'team' && teamById.get(scopeId)?.buId === auth.authUser.buId) {
        scopeType = 'team';
      } else {
        if (scopeType === 'bu' && query.scopeId && query.scopeId !== auth.authUser.buId) {
          return {
            status: 403,
            error: 'BU admins can only view executive reports for their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          };
        }
        clamped = scopeType === 'org';
        scopeType = 'bu';
        scopeId = auth.authUser.buId;
      }
    }

    const scopeNode =
      scopeType === 'team'
        ? teamById.get(scopeId)
        : scopeType === 'bu'
          ? buById.get(scopeId)
          : primaryOrg;
    if (!scopeNode && scopeType !== 'org') {
      return {
        status: 404,
        error: `Scope ${scopeType}:${scopeId} not found`,
        code: 'NOT_FOUND',
      };
    }
    const scopeName = scopeNode?.name ?? scopeId;
    const scopeMonthlyUncapped = Boolean(scopeNode?.policy.monthlyUncapped);
    const effectiveBudgetUsd =
      scopeNode && !scopeMonthlyUncapped ? scopeNode.effectiveLimitUsd : null;

    const scopedAllUsers = allOrgUsers.filter((u) =>
      scopeType === 'team'
        ? u.teamId === scopeId
        : scopeType === 'bu'
          ? u.buId === scopeId
          : true,
    );
    const scopedUsers = scopedAllUsers.filter((u) => u.status === 'active');
    const scopedUserIds = new Set(scopedUsers.map((u) => u.userId));

    const omitOrgCommitments =
      auth.authUser?.role === 'bu_admin' || auth.authUser?.role === 'team_manager';

    const { startDate: monthStartDate, nextStartDate: nextMonthStartDate } = getBillingMonthBounds(
      currentBillingMonth,
      billingCycleStartDay,
    );
    const currentNextMonthStartIso = getLocalMidnightIsoInTz(nextMonthStartDate, timeZone);
    const { startDate: targetPeriodStart, nextStartDate: targetNextStart } = getBillingMonthBounds(
      targetBillingMonth,
      billingCycleStartDay,
    );
    const targetPeriodEnd = addDaysToDateKey(targetNextStart, -1);
    const targetSinceIso = getLocalMidnightIsoInTz(targetPeriodStart, timeZone);
    const targetUntilIso = getLocalMidnightIsoInTz(targetNextStart, timeZone);

    // A team report shows the cost center of its own unit, not those of the whole organization.
    const bvaBuId =
      scopeType === 'org'
        ? undefined
        : scopeType === 'bu'
          ? scopeId
          : teamById.get(scopeId)?.buId;
    const bvaSnapshotSelection =
      existingClosure?.status === 'locked' && existingClosure.snapshot
        ? selectClosedSnapshotRowsForScope(
            existingClosure.snapshot,
            bvaBuId ? 'bu' : 'org',
            bvaBuId ?? (primaryOrg?.orgId ?? ''),
          )
        : null;
    const usedClosedSnapshot = Boolean(
      existingClosure?.status === 'locked' &&
        existingClosure.snapshot &&
        bvaSnapshotSelection?.eligible,
    );

    const unified = await fetchUnifiedTelemetry({
      services,
      opsSettings,
      users: scopedAllUsers,
      catalog,
      primaryOrgId: primaryOrg?.orgId ?? '',
      source: 'all',
      windowKeys: dayKeys,
      fetchSinceIso,
      fetchUntilIso,
      includeHeatmap: false,
      includeHourly: false,
      hourlySinceIso: sinceIso,
      hourlyUntilIso: untilIso,
      filter: {
        orgId: scopeType === 'org' ? scopeId : undefined,
        buId: scopeType === 'bu' ? scopeId : undefined,
        teamId: scopeType === 'team' ? scopeId : undefined,
      },
      providerFilter: 'all',
      allowOrgWideLitellm: false,
      now,
    });

    const unifiedCoversCurrentMonth =
      scopeType === 'org' &&
      Date.parse(fetchSinceIso) <= Date.parse(monthStartIso) &&
      (!fetchUntilIso || Date.parse(fetchUntilIso) >= Date.parse(currentNextMonthStartIso));
    const unifiedCoversTargetMonth =
      scopeType !== 'team' &&
      Date.parse(fetchSinceIso) <= Date.parse(targetSinceIso) &&
      (!fetchUntilIso || Date.parse(fetchUntilIso) >= Date.parse(targetUntilIso));

    const [commitmentsRes, periodSnapshot] = await Promise.all([
      omitOrgCommitments
        ? Promise.resolve(emptyCommitmentsUtilizationResult(targetBillingMonth))
        : computeCommitmentsUtilization(
            services,
            opsSettings,
            { status: 'active' },
            now,
            unifiedCoversCurrentMonth
              ? {
                  catalog,
                  primaryOrgId: primaryOrg?.orgId ?? '',
                  allUsers: allOrgUsers,
                  unified,
                }
              : undefined,
          ),
      usedClosedSnapshot && existingClosure?.snapshot && bvaSnapshotSelection
        ? Promise.resolve<PeriodChargebackSnapshot>({
            billingMonth: targetBillingMonth,
            periodStart: existingClosure.snapshot.periodStart ?? targetPeriodStart,
            periodEnd: existingClosure.snapshot.periodEnd ?? targetPeriodEnd,
            totalSpendUsd: bvaBuId
              ? Number(
                  bvaSnapshotSelection.rows
                    .reduce((sum, r) => sum + r.actualSpendUsd, 0)
                    .toFixed(4),
                )
              : existingClosure.snapshot.totalSpendUsd,
            totalBudgetUsd: bvaBuId
              ? Number(
                  bvaSnapshotSelection.rows
                    .reduce((sum, r) => sum + r.effectiveBudgetUsd, 0)
                    .toFixed(2),
                )
              : existingClosure.snapshot.totalBudgetUsd,
            totalAllocatedBudgetUsd:
              !bvaBuId && existingClosure.snapshot.totalAllocatedBudgetUsd !== undefined
                ? existingClosure.snapshot.totalAllocatedBudgetUsd
                : Number(
                    bvaSnapshotSelection.rows
                      .reduce((sum, r) => sum + r.allocatedBudgetUsd, 0)
                      .toFixed(2),
                  ),
            totalTopUpsGrantedUsd:
              !bvaBuId && existingClosure.snapshot.totalTopUpsGrantedUsd !== undefined
                ? existingClosure.snapshot.totalTopUpsGrantedUsd
                : Number(
                    bvaSnapshotSelection.rows
                      .reduce((sum, r) => sum + (r.topUpsGrantedUsd ?? 0), 0)
                      .toFixed(2),
                  ),
            unattributedSpendUsd: bvaBuId
              ? 0
              : (existingClosure.snapshot.unattributedSpendUsd ?? 0),
            costCenters: bvaSnapshotSelection.rows,
            degraded: false,
            dataUnavailable: false,
            dataUnavailableReason: null,
          })
        : computePeriodChargebackSnapshot(
            services,
            targetBillingMonth,
            opsSettings,
            scopeType === 'org' ? undefined : { buId: bvaBuId },
            {
              tree,
              catalog,
              allUsers: allOrgUsers,
              ...(unifiedCoversTargetMonth ? { unified } : {}),
            },
          ),
    ]);

    let totalSpendUsd = 0;
    let totalRequests = 0;
    let totalTokens = 0;
    let totalInputTokens = 0;
    let totalCachedTokens = 0;
    let cacheSavingsUsd = 0;
    let downgradeSavingsUsd = 0;
    let mtdSpendUsd = 0;
    const spendByDay = new Map<string, number>();
    const activeUsers = new Set<string>();
    const modelAgg = new Map<
      string,
      {
        requestCount: number;
        totalTokens: number;
        totalInputTokens: number;
        cachedInputTokens: number;
        totalUsd: number;
      }
    >();

    for (const b of unified.activeBuckets) {
      if (isInternalProbeBucket(b)) continue;
      if (scopeType === 'bu' && b.buId !== scopeId) continue;
      if (scopeType === 'team' && b.teamId !== scopeId) continue;

      const cost = computeUsageCost(b, catalogById);
      spendByDay.set(b.usageDate, (spendByDay.get(b.usageDate) ?? 0) + cost.totalUsd);
      if (b.usageDate >= monthStartDate && b.usageDate <= todayKey) mtdSpendUsd += cost.totalUsd;

      if (b.usageDate < rangeStartDate || b.usageDate > rangeEndDate) continue;

      totalSpendUsd += cost.totalUsd;
      totalRequests += b.requestCount;
      totalTokens += cost.totalTokens;
      totalInputTokens += cost.totalInputTokens;
      totalCachedTokens += cost.cachedInputTokens;
      cacheSavingsUsd += cost.cacheSavingsUsd;
      downgradeSavingsUsd += cost.downgradeSavingsUsd;
      if (b.userId && scopedUserIds.has(b.userId)) {
        activeUsers.add(b.userId);
      }

      const m = modelAgg.get(cost.resolvedModel) ?? {
        requestCount: 0,
        totalTokens: 0,
        totalInputTokens: 0,
        cachedInputTokens: 0,
        totalUsd: 0,
      };
      m.requestCount += b.requestCount;
      m.totalTokens += cost.totalTokens;
      m.totalInputTokens += cost.totalInputTokens;
      m.cachedInputTokens += cost.cachedInputTokens;
      m.totalUsd += cost.totalUsd;
      modelAgg.set(cost.resolvedModel, m);
    }

    const monthEnd = forecastMonthEnd({
      dailySpend: Array.from(spendByDay, ([date, spendUsd]) => ({ date, spendUsd })),
      todayKey,
      monthStartDate,
      nextMonthStartDate,
      monthToDateUsd: mtdSpendUsd,
      monthlyCapUsd: effectiveBudgetUsd,
    });
    const statisticalForecast: StatisticalForecast = {
      p10EomUsd: monthEnd.p10EomUsd,
      p50EomUsd: monthEnd.p50EomUsd,
      p90EomUsd: monthEnd.p90EomUsd,
      exhaustionProbabilityPct: monthEnd.exhaustionProbabilityPct,
      weekdayAvgUsd: monthEnd.weekdayAvgUsd,
      weekendAvgUsd: monthEnd.weekendAvgUsd,
    };
    const utilizationPct =
      effectiveBudgetUsd && effectiveBudgetUsd > 0
        ? computeUtilizationPct(totalSpendUsd, effectiveBudgetUsd)
        : null;
    const cacheHitRatePct =
      totalInputTokens > 0
        ? Number(((totalCachedTokens / totalInputTokens) * 100).toFixed(1))
        : 0;
    const totalOptimizationSavingsUsd = Number((cacheSavingsUsd + downgradeSavingsUsd).toFixed(4));
    const provisionedUsersCount = scopedUsers.length;
    const activeUsersCount = activeUsers.size;
    const adoptionRatePct =
      provisionedUsersCount > 0
        ? Number(Math.min(100, (activeUsersCount / provisionedUsersCount) * 100).toFixed(1))
        : 0;

    const { savingsUsd: paygVsSeatsSavingsUsd } = compareWithSeats({
      seatPriceConfirmed: opsSettings.seatPriceConfirmed,
      seatPriceUsd: opsSettings.seatBenchmarkUsdPerUser,
      activePeople: activeUsersCount,
      monthFraction: getMonthFraction({
        range: query.range,
        month: query.month,
        dayCount: dayKeys.length,
        billingMonth: currentBillingMonth,
        billingCycleStartDay,
      }),
      spendUsd: totalSpendUsd,
    });

    const topModels = Array.from(modelAgg.entries())
      .map(([modelId, m]) => {
        const entry = catalogById.get(modelId) ?? getDefaultModelPricing(modelId);
        const provider = inferModelProvider(modelId, catalogById);
        return {
          modelId,
          displayName: entry?.displayName ?? modelId,
          provider,
          requestCount: Math.round(m.requestCount),
          totalTokens: Math.round(m.totalTokens),
          totalUsd: Number(m.totalUsd.toFixed(4)),
          sharePct:
            totalSpendUsd > 0 ? Number(((m.totalUsd / totalSpendUsd) * 100).toFixed(1)) : 0,
          cacheHitRatePct:
            m.totalInputTokens > 0
              ? Number(((m.cachedInputTokens / m.totalInputTokens) * 100).toFixed(1))
              : 0,
        };
      })
      .sort((a, b) => b.totalUsd - a.totalUsd || b.requestCount - a.requestCount)
      .slice(0, 10);

    const isExactSingleTargetMonth =
      rangeStartDate === targetPeriodStart &&
      (rangeEndDate === targetPeriodEnd || targetBillingMonth === currentBillingMonth);
    const applyLockedMonth = existingClosure?.status === 'locked' && isExactSingleTargetMonth;
    const displayCurrency: DisplayCurrency = applyLockedMonth
      ? existingClosure.frozenCurrency
      : (opsSettings.displayCurrency ?? 'USD');
    const exchangeRateToUsd = applyLockedMonth
      ? existingClosure.frozenFxRate
      : (opsSettings.exchangeRateToUsd ?? 1);

    const liveSha256 = computeDeterministicChargebackSha256({
      billingMonth: targetBillingMonth,
      frozenCurrency: displayCurrency,
      frozenFxRate: exchangeRateToUsd,
      totalSpendUsd: periodSnapshot.totalSpendUsd,
      totalBudgetUsd: periodSnapshot.totalBudgetUsd,
      costCenters: periodSnapshot.costCenters,
    });
    const hasLockedChecksum =
      applyLockedMonth && Boolean(existingClosure?.exportSha256);

    const effectiveTotalSpendUsd =
      usedClosedSnapshot && unified.dataUnavailable && scopeType === 'org' && isExactSingleTargetMonth
        ? periodSnapshot.totalSpendUsd
        : totalSpendUsd;
    const effectiveUtilizationPct =
      effectiveBudgetUsd && effectiveBudgetUsd > 0
        ? computeUtilizationPct(effectiveTotalSpendUsd, effectiveBudgetUsd)
        : utilizationPct;
    const lockedDisplayCurrency: DisplayCurrency | null = applyLockedMonth
      ? (existingClosure.frozenCurrency ?? existingClosure.snapshot?.displayCurrency ?? null)
      : null;
    const lockedExchangeRate: number | null = applyLockedMonth
      ? (existingClosure.frozenFxRate ?? existingClosure.snapshot?.exchangeRateToUsd ?? null)
      : null;
    const reportDegraded =
      unified.degraded || commitmentsRes.degraded || periodSnapshot.degraded;
    const reportDataUnavailable =
      unified.dataUnavailable || periodSnapshot.dataUnavailable;
    const reportDataUnavailableReason = reportDataUnavailable
      ? (unified.dataUnavailableReason ??
          periodSnapshot.dataUnavailableReason ??
          DEFAULT_DATA_UNAVAILABLE_REASON)
      : null;
    const budgetsReflectCurrentConfig =
      !usedClosedSnapshot && targetBillingMonth < currentBillingMonth;

    const totalAllocatedBudgetUsd = Number(
      periodSnapshot.costCenters.reduce((s, r) => s + r.allocatedBudgetUsd, 0).toFixed(2),
    );
    const totalEffectiveBudgetUsd = Number(
      (usedClosedSnapshot && scopeType === 'org'
        ? periodSnapshot.totalBudgetUsd
        : periodSnapshot.costCenters.reduce((s, r) => s + r.effectiveBudgetUsd, 0)
      ).toFixed(2),
    );
    // Includes spend that belongs to no cost center, so it matches the total at the top.
    const totalActualBvaSpendUsd = Number(periodSnapshot.totalSpendUsd.toFixed(2));

    const report: ExecutiveReportPayload = {
      generatedAt: now.toISOString(),
      period: {
        range: query.range,
        from: rangeStartDate,
        to: rangeEndDate,
        billingMonth: targetBillingMonth,
        timezone: timeZone,
        displayCurrency,
        exchangeRateToUsd,
      },
      scope: {
        scopeType,
        scopeId,
        scopeName,
        ...(clamped ? { clamped: true } : {}),
      },
      kpis: {
        totalSpendUsd: Number(effectiveTotalSpendUsd.toFixed(4)),
        effectiveBudgetUsd,
        utilizationPct: effectiveUtilizationPct,
        totalRequests: Math.round(totalRequests),
        totalTokens: Math.round(totalTokens),
        activeUsersCount,
        provisionedUsersCount,
        adoptionRatePct,
        cacheHitRatePct,
        cacheSavingsUsd: Number(cacheSavingsUsd.toFixed(4)),
        downgradeSavingsUsd: Number(downgradeSavingsUsd.toFixed(4)),
        totalOptimizationSavingsUsd,
        paygVsSeatsSavingsUsd,
        projectedEomUsd: monthEnd.projectedEomUsd,
        statisticalForecast,
      },
      bva: {
        summary: {
          totalAllocatedBudgetUsd,
          totalEffectiveBudgetUsd,
          totalActualSpendUsd: totalActualBvaSpendUsd,
          netVarianceUsd: Number((totalActualBvaSpendUsd - totalEffectiveBudgetUsd).toFixed(2)),
        },
        rows: periodSnapshot.costCenters,
      },
      commitments: {
        summary: commitmentsRes.summary,
        items: commitmentsRes.commitments,
      },
      topModels,
      periodLock: {
        billingMonth: targetBillingMonth,
        status: existingClosure?.status ?? 'open',
        exportSha256: hasLockedChecksum ? existingClosure!.exportSha256! : liveSha256,
        checksumSource: hasLockedChecksum ? 'period_lock' : 'live_preview',
        frozenCurrency: existingClosure?.frozenCurrency ?? displayCurrency,
        frozenFxRate: existingClosure?.frozenFxRate ?? exchangeRateToUsd,
        lockedBy: existingClosure?.lockedBy ?? null,
        lockedAt: existingClosure?.lockedAt ?? null,
        disputeNotes: existingClosure?.disputeNotes ?? null,
      },
      lockedDisplayCurrency,
      lockedExchangeRate,
      snapshotUsed: usedClosedSnapshot,
      isClosedSnapshot: usedClosedSnapshot,
      budgetsReflectCurrentConfig,
      degraded: reportDegraded,
      dataUnavailable: reportDataUnavailable,
      dataUnavailableReason: reportDataUnavailableReason,
      sourceHealth: unified.sourceHealth,
    };

    return { status: 200, report };
      },
      {
        shouldCache: (res) =>
          res.status === 200 && !res.report.degraded && !res.report.dataUnavailable,
      },
    );

    if (outcome.status !== 200) {
      return reply.code(outcome.status).send({ error: outcome.error, code: outcome.code });
    }
    const { report } = outcome;

    if (query.format === 'html') {
      if (report.dataUnavailable) {
        return reply.code(503).send({
          error: report.dataUnavailableReason ?? DEFAULT_DATA_UNAVAILABLE_REASON,
          code: 'DATA_UNAVAILABLE',
        });
      }
      const html = renderExecutiveReportHtml(report);
      return reply
        .header('Content-Type', 'text/html; charset=utf-8')
        .header(
          'Content-Disposition',
          `inline; filename="agy-finops-executive-report-${targetBillingMonth}.html"`,
        )
        .send(html);
    }

    return report;
  });
}
